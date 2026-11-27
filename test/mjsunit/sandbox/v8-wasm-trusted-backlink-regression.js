// Experimental V8 regression test for missed relocation of
// WasmTrustedInstanceData::instance_object.
//
// Run from the V8 checkout with:
// tools/run-tests.py --outdir=out.gn/x64.release //   mjsunit/*v8-wasm-trusted-backlink-regression*
//
// Flags: --sandbox-testing --expose-gc --allow-natives-syntax
// Flags: --no-memory-pool --no-parallel-compaction --max-old-space-size=2054
//
// Sandbox.MemoryView is used only to clear the in-sandbox
// EVACUATION_CANDIDATE hint after V8 has selected the page. This is a
// privileged sandbox-testing setup, not a demonstration that an ordinary
// web page can corrupt this flag. A positive signal requires a repeatable
// stale-pointer / memory-safety failure; stack metadata alone is diagnostic.

d8.file.execute("test/mjsunit/wasm/wasm-module-builder.js");

const kChunkMask = ~0x3ffff;
const kNotNormalOldPageMask =
    (1 << 3) | (1 << 4) | (1 << 6);  // FROM_PAGE | TO_PAGE | LARGE_PAGE
const kEvacuationCandidateMask = 1 << 7;

const memory = new DataView(new Sandbox.MemoryView(0, 0x100000000));
const pageOf = obj => Sandbox.getAddressOf(obj) & kChunkMask;
const flagsOf = page => memory.getUint32(page, true);

let capturedStack = null;
function captureStackFromWasm() {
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

instance.exports.entry();
assertTrue(typeof capturedStack === 'string');
assertTrue(capturedStack.includes('wasm-function'));
capturedStack = null;

// Fill and promote old space, then measure occupancy of the target page.
// The measured count is printed so a non-triggering layout is diagnosable.
let population = [];
for (let i = 0; i < 300000; i++) {
  population.push({ a: i, b: i + 1, c: i + 2, d: i + 3 });
}
gc();
gc();

const targetPage = pageOf(instance);
const pageObjects = [];
for (const obj of population) {
  const page = pageOf(obj);
  if (page !== targetPage) continue;
  if (flagsOf(page) & kNotNormalOldPageMask) continue;
  pageObjects.push(obj);
}
print('TARGET_PAGE_OBJECT_COUNT=' + pageObjects.length);
print('TARGET_PAGE_FLAGS_BEFORE=' + flagsOf(targetPage).toString(16));

// A 256 KiB page cannot contain 7,000 ordinary objects of this shape.
// Use a conservative measured threshold rather than an impossible cutoff.
if (pageObjects.length < 1500) {
  print('INCONCLUSIVE: target page occupancy below 1500 objects');
  quit(0);
}

// Retain sparse anchors so the page is eligible for evacuation.
const anchors = [];
for (let i = 0; i < pageObjects.length; i += 64) {
  anchors.push(pageObjects[i]);
}
population = null;
pageObjects.length = 0;

function workerCode() {
  onmessage = function ({ data: { page } }) {
    const workerMemory = new DataView(
        new Sandbox.MemoryView(0, 0x100000000));
    const kFlag = 1 << 7;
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
      workerMemory.setUint32(page, flags & ~kFlag, true);
    }

    %Resume(syncPoint);
    postMessage(changed ? 'candidate-flag-cleared' : 'page-not-a-candidate');
  };
}

const worker = new Worker(workerCode, { type: 'function' });
worker.postMessage({ page: targetPage });
assertEquals('ready', worker.getMessage());

// Trigger major collection while the worker is synchronized with marking.
gc();
const workerResult = worker.getMessage();
worker.terminate();
print('EVACUATION_FLAG_RESULT=' + workerResult);
print('TARGET_PAGE_FLAGS_AFTER=' + flagsOf(targetPage).toString(16));

if (workerResult !== 'candidate-flag-cleared') {
  print('INCONCLUSIVE: ' + workerResult);
  quit(0);
}

const churn = [];
for (let i = 0; i < 150000; i++) churn.push({ value: i });

instance.exports.entry();
assertTrue(typeof capturedStack === 'string');
assertTrue(capturedStack.includes('wasm-function'));
print('PASS: stack consumer survived the manipulated evacuation scenario');
