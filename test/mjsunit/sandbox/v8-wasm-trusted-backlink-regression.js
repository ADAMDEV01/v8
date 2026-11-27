// Experimental V8 regression test for missed relocation of
// WasmTrustedInstanceData::instance_object.
//
// Place this file under test/mjsunit/sandbox/ in a V8 checkout and run it
// with:
// tools/run-tests.py --outdir=out.gn/x64.release \
//   mjsunit/sandbox/v8-wasm-trusted-backlink-regression
//
// Flags: --sandbox-testing --expose-gc --allow-natives-syntax
// Flags: --no-memory-pool --no-parallel-compaction --max-old-space-size=2054
//
// This test uses Sandbox.MemoryView only to clear the in-sandbox
// EVACUATION_CANDIDATE hint after V8 has selected the page. It does not
// attempt an out-of-sandbox read/write or code execution. A positive signal
// is a crash or incorrect Wasm stack metadata when Error.stack consumes the
// trusted backlink after compaction. No local d8 build was available when
// this test was drafted, so the test remains UNVERIFIED.

d8.file.execute("test/mjsunit/wasm/wasm-module-builder.js");

const kChunkMask = ~0x3ffff;
const kNotNormalOldPageMask =
    (1 << 3) | (1 << 4) | (1 << 6);  // FROM_PAGE | TO_PAGE | LARGE_PAGE

const memory = new DataView(new Sandbox.MemoryView(0, 0x100000000));
const pageOf = obj => Sandbox.getAddressOf(obj) & kChunkMask;
const flagsOf = page => memory.getUint32(page, true);

let capturedStack = null;
function captureStackFromWasm() {
  // This matches the pattern used by test/mjsunit/wasm/stack.js. Formatting
  // the stack while the Wasm frame is live reaches FrameSummary's
  // WasmFrameSummary::wasm_instance() -> instance_object() backlink.
  capturedStack = new Error().stack;
}

const builder = new WasmModuleBuilder();
builder.addImport('m', 'capture', kSig_v_v);
builder.addFunction('entry', kSig_v_v)
    .addBody([kExprCallFunction, 0])
    .exportAs('entry');
const wasmModule = new WebAssembly.Module(builder.toBuffer());
const instance = new WebAssembly.Instance(wasmModule, {
  m: { capture: captureStackFromWasm }
});

// Baseline: the same stack-trace consumer must work before any GC
// manipulation. This also forces the Wasm entry point to compile up front.
instance.exports.entry();
assertTrue(typeof capturedStack === 'string');
assertTrue(capturedStack.includes('wasm-function'));
capturedStack = null;

// Make the target WasmInstanceObject old-space resident before filling old
// space. Its page must share a sufficiently populated old-space page with the
// ballast below; otherwise this run is inconclusive rather than a failure.
let population = [];
for (let i = 0; i < 300000; i++) {
  population.push({ a: i, b: i + 1, c: i + 2, d: i + 3 });
}
// Promote the population and let the heap settle before measuring page
// occupancy for the final major collection.
gc();
gc();

const targetPage = pageOf(instance);
const pageObjects = new Map();
for (const obj of population) {
  const page = pageOf(obj);
  if (flagsOf(page) & kNotNormalOldPageMask) continue;
  let objects = pageObjects.get(page);
  if (!objects) pageObjects.set(page, objects = []);
  objects.push(obj);
}

const targetPageObjectCount = pageObjects.get(targetPage)?.length ?? 0;
if (targetPageObjectCount < 7000) {
  print('INCONCLUSIVE: WasmInstanceObject page was not densely populated');
  quit(0);
}

// Retain sparse anchors so old-space pages become evacuation candidates.
// The instance itself remains rooted independently by the `instance` local.
let anchors = [];
for (const objects of pageObjects.values()) {
  for (let i = 0; i < objects.length; i += 64) {
    anchors.push(objects[i]);
  }
}
population = null;
pageObjects.clear();

function workerCode() {
  onmessage = function ({ data: { page } }) {
    const workerMemory = new DataView(
        new Sandbox.MemoryView(0, 0x100000000));
    const kFlag = 1 << 7;

    %BlockAt('ConcurrentMarkerMajorBgThread', 10000);
    postMessage('ready');
    %WaitUntilBlocked('ConcurrentMarkerMajorBgThread', 10000);

    const flags = workerMemory.getUint32(page, true);
    const changed = (flags & kFlag) !== 0;
    if (changed) {
      // Deliberately corrupt only the in-sandbox fast-path flag. The trusted
      // BasePage evacuation metadata remains unchanged.
      workerMemory.setUint32(page, flags & ~kFlag, true);
    }

    %Resume('ConcurrentMarkerMajorBgThread');
    postMessage(changed ? 'candidate-flag-cleared' : 'page-not-a-candidate');
  };
}

const worker = new Worker(workerCode, { type: 'function' });
worker.postMessage({ page: targetPage });
assertEquals('ready', worker.getMessage());

// Candidate selection happens before the concurrent marking synchronization
// point. The worker clears the sandbox-visible flag while the trusted page
// metadata continues to identify the page as an evacuation candidate.
gc();
const workerResult = worker.getMessage();
worker.terminate();

if (workerResult !== 'candidate-flag-cleared') {
  print('INCONCLUSIVE: target page was not selected for evacuation');
  quit(0);
}

// Create bounded allocation pressure so the evacuated page is more likely
// to be reused before the stale backlink is consumed. Keep the allocations
// alive until after the stack-trace access.
const churn = [];
for (let i = 0; i < 150000; i++) {
  churn.push({ value: i });
}

// Exercise the ordinary Wasm stack-trace consumer after compaction. If the
// trusted backlink was not updated, this may crash or produce invalid stack
// metadata when V8 reads instance_object()->module_object()->script().
instance.exports.entry();
assertTrue(typeof capturedStack === 'string');
assertTrue(capturedStack.includes('wasm-function'));
print('PASS: Wasm stack trace remained valid after evacuation');
