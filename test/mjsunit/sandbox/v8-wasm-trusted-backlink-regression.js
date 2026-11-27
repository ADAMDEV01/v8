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
// trusted backlink after compaction. This remains an experimental regression
// test until it produces a repeatable result on a V8 build with test-only
// synchronization points enabled.

d8.file.execute("test/mjsunit/wasm/wasm-module-builder.js");

const kChunkMask = ~0x3ffff;
const kNotNormalOldPageMask =
    (1 << 3) | (1 << 4) | (1 << 6);  // FROM_PAGE | TO_PAGE | LARGE_PAGE

const memory = new DataView(new Sandbox.MemoryView(0, 0x100000000));
const pageOf = obj => Sandbox.getAddressOf(obj) & kChunkMask;
const flagsOf = page => memory.getUint32(page, true);

let capturedStack = null;
function captureStackFromWasm() {
  // Formatting the stack while the Wasm frame is live reaches
  // WasmFrameSummary::wasm_instance() -> instance_object().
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

// Baseline: exercise the stack-trace consumer before GC manipulation.
instance.exports.entry();
assertTrue(typeof capturedStack === 'string');
assertTrue(capturedStack.includes('wasm-function'));
capturedStack = null;

// Populate old space and promote objects so the target instance page can be
// measured reliably. If the page is not densely populated, this run is
// inconclusive rather than a security finding.
let population = [];
for (let i = 0; i < 300000; i++) {
  population.push({ a: i, b: i + 1, c: i + 2, d: i + 3 });
}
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

// Retain sparse anchors so old-space pages can become evacuation candidates.
// The Wasm instance remains rooted independently by the instance local.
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
    const kFlag = 1 << 7;  // EVACUATION_CANDIDATE
    const syncPoint = 'ConcurrentMarkerMajorBgThread';

    %BlockAt(syncPoint, 10000);
    postMessage('ready');
    const blocked = %WaitUntilBlocked(syncPoint, 10000);
    if (!blocked) {
      %Resume(syncPoint);
      postMessage('syncpoint-not-reached');
      return;
    }

    const flags = workerMemory.getUint32(page, true);
    const changed = (flags & kFlag) !== 0;
    if (changed) {
      // Clear only the sandbox-visible flag; trusted BasePage metadata is
      // intentionally left untouched.
      workerMemory.setUint32(page, flags & ~kFlag, true);
    }

    %Resume(syncPoint);
    postMessage(changed ? 'candidate-flag-cleared' : 'page-not-a-candidate');
  };
}

const worker = new Worker(workerCode, { type: 'function' });
worker.postMessage({ page: targetPage });
assertEquals('ready', worker.getMessage());

// First major collection after dropping most page references. The worker
// clears the untrusted fast-path flag while trusted page metadata still marks
// the page for evacuation.
gc();
const workerResult = worker.getMessage();
worker.terminate();

if (workerResult !== 'candidate-flag-cleared') {
  print('INCONCLUSIVE: ' + workerResult);
  quit(0);
}

// Create bounded allocation pressure before consuming the trusted backlink.
const churn = [];
for (let i = 0; i < 150000; i++) {
  churn.push({ value: i });
}

instance.exports.entry();
assertTrue(typeof capturedStack === 'string');
assertTrue(capturedStack.includes('wasm-function'));
print('PASS: Wasm stack trace remained valid after evacuation');
