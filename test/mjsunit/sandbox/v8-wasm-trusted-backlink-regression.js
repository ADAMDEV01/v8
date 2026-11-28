// Experimental V8 regression test for missed relocation of
// WasmTrustedInstanceData::instance_object.
//
// Run from the V8 checkout with:
// tools/run-tests.py --outdir=out.gn/x64.release //   sandbox/v8-wasm-trusted-backlink-regression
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
const kInstanceCount = 8192;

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
const imports = { m: { capture: captureStackFromWasm } };

let instances = [];
for (let i = 0; i < kInstanceCount; i++) {
  instances.push(new WebAssembly.Instance(wasmModule, imports));
}

instances[0].exports.entry();
assertTrue(typeof capturedStack === 'string');
assertTrue(capturedStack.includes('wasm-function'));
capturedStack = null;

// WasmInstanceObject wrappers are allocated directly in old space. Allocate
// them in a tight loop, collect while all are rooted, then identify the
// densest normal old-space page by their actual addresses. This avoids using
// unrelated ordinary objects allocated after a single Wasm instance.
gc();
gc();

const objectsByPage = new Map();
for (const obj of instances) {
  const page = pageOf(obj);
  if (flagsOf(page) & kNotNormalOldPageMask) continue;
  let objects = objectsByPage.get(page);
  if (objects === undefined) {
    objects = [];
    objectsByPage.set(page, objects);
  }
  objects.push(obj);
}

let targetPage = 0;
let pageObjects = [];
for (const [page, objects] of objectsByPage) {
  if (objects.length > pageObjects.length) {
    targetPage = page;
    pageObjects = objects;
  }
}

print('WASM_INSTANCES_CREATED=' + instances.length);
print('TARGET_PAGE_OBJECT_COUNT=' + pageObjects.length);

// The page must contain enough live WasmInstanceObjects to be a meaningful
// evacuation target. Do not lower this threshold to force a nominal pass.
if (pageObjects.length < 1500) {
  print('INCONCLUSIVE: densest Wasm instance page has fewer than 1500 objects');
  quit(0);
}
print('TARGET_PAGE_FLAGS_BEFORE=' + flagsOf(targetPage).toString(16));

const targetInstance = pageObjects[0];
// Keep only sparse anchors on the selected page, plus the instance whose
// trusted backlink will be consumed after evacuation.
const anchors = [];
for (let i = 0; i < pageObjects.length; i += 64) {
  anchors.push(pageObjects[i]);
}
if (!anchors.includes(targetInstance)) anchors.push(targetInstance);

instances = null;
pageObjects = null;
objectsByPage.clear();

// Candidate selection runs in MarkCompactCollector::Prepare(), before
// concurrent marking, and uses live-byte data from the previous major GC.
// This preparatory GC refreshes that data after most wrappers become dead.
// The following GC can then select the now-sparse page before its marker runs.
gc();
if (pageOf(targetInstance) !== targetPage) {
  print('INCONCLUSIVE: target instance moved during the preparatory GC');
  quit(0);
}
print('PREPARED_TARGET_PAGE_FLAGS=' + flagsOf(targetPage).toString(16));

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
assertTrue(anchors.length > 0);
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

targetInstance.exports.entry();
assertTrue(typeof capturedStack === 'string');
assertTrue(capturedStack.includes('wasm-function'));
print('PASS: stack consumer survived the manipulated evacuation scenario');
