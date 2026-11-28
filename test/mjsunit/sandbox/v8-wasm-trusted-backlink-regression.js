// Experimental V8 regression test for missed relocation of
// WasmTrustedInstanceData::instance_object.
//
// Run with the x64.release build recipe in:
// .github/workflows/v8-wasm-trusted-backlink.yml
//
// Flags: --sandbox-testing --expose-gc --allow-natives-syntax
// Flags: --no-memory-pool --no-parallel-compaction --no-concurrent-sweeping
// Flags: --stress-compaction
// Flags: --concurrent-marking-max-worker-num=1
// Flags: --max-old-space-size=2054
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
const kInstanceCount = 8192;

const memory = new DataView(new Sandbox.MemoryView(0, 0x100000000));
const pageOf = obj => Sandbox.getAddressOf(obj) & kChunkMask;
const flagsOf = page => memory.getUint32(page, true);

let capturedStack = null;
function captureStackFromWasm() {
  capturedStack = new Error().stack;
}

function makeModule(withNop) {
  const builder = new WasmModuleBuilder();
  builder.addImport('m', 'capture', kSig_v_v);
  const body = withNop
      ? [kExprNop, kExprCallFunction, 0]
      : [kExprCallFunction, 0];
  builder.addFunction('entry', kSig_v_v)
      .addBody(body)
      .exportAs('entry');
  return new WebAssembly.Module(builder.toBuffer());
}

const fillerModule = makeModule(false);
const targetModule = makeModule(true);
const imports = { m: { capture: captureStackFromWasm } };

let instances = [];
let fillerInstance = null;
let targetInstance = null;
for (let i = 0; i < kInstanceCount; i++) {
  const isTarget = i === 2048;
  const instance = new WebAssembly.Instance(
      isTarget ? targetModule : fillerModule, imports);
  instances.push(instance);
  if (i === 0) fillerInstance = instance;
  if (isTarget) targetInstance = instance;
}

function getStack(instance) {
  capturedStack = null;
  instance.exports.entry();
  assertTrue(typeof capturedStack === 'string');
  assertTrue(capturedStack.includes('wasm-function'));
  return capturedStack;
}

function wasmFrame(stack) {
  const lines = stack.split('\n');
  for (const line of lines) {
    if (line.includes('wasm-function')) return line;
  }
  return null;
}

// The target and filler modules differ by a NOP, giving them distinct Wasm
// script identities. Compare only the Wasm frame so the JS caller line does
// not affect the identity check.
const fillerStack = getStack(fillerInstance);
const targetStack = getStack(targetInstance);
const fillerWasmFrame = wasmFrame(fillerStack);
const targetWasmFrame = wasmFrame(targetStack);
assertTrue(fillerWasmFrame !== null);
assertTrue(targetWasmFrame !== null);
assertTrue(fillerWasmFrame !== targetWasmFrame);

// WasmInstanceObject wrappers are allocated directly in old space. Finish a
// warmup major GC first, then measure the target's current page. The final GC
// uses --stress-compaction to select all eligible old pages before marking.
gc();
const originalTargetAddress = Sandbox.getAddressOf(targetInstance);
const targetPage = pageOf(targetInstance);
const pageObjects = instances.filter(obj => pageOf(obj) === targetPage);
print('WASM_INSTANCES_CREATED=' + instances.length);
print('TARGET_PAGE_OBJECT_COUNT=' + pageObjects.length);

// --stress-compaction selects all eligible normal old-space pages, independent
// of fragmentation. Only reject pages that are not ordinary old-space pages.
if ((flagsOf(targetPage) & kNotNormalOldPageMask) !== 0) {
  print('INCONCLUSIVE: target instance is not on a normal old-space page');
  quit(0);
}
print('TARGET_PAGE_FLAGS_BEFORE=' + flagsOf(targetPage).toString(16));
function workerCode() {
  onmessage = function ({ data: { page } }) {
    const workerMemory = new DataView(
        new Sandbox.MemoryView(0, 0x100000000));
    const kFlag = 1 << 7;
    const mainSyncPoint = 'ConcurrentMarkerMajorMainThread';
    const backgroundSyncPoint = 'ConcurrentMarkerMajorBgThread';

    // The regression run caps marking concurrency at one task. Depending
    // on the scheduler, that task can run on the joining thread or a
    // background worker. Arm both points and accept whichever one is used.
    %BlockAt(mainSyncPoint, 30000);
    %BlockAt(backgroundSyncPoint, 30000);
    postMessage({
      ready: true,
      sandboxBase: Sandbox.base,
      sandboxByteLength: Sandbox.byteLength
    });
    let mainBlocked = false;
    let backgroundBlocked = false;
    // Poll both points within the 30-second BlockAt window. This avoids
    // missing a marker that reaches its point shortly after the first wait
    // expires.
    for (let attempt = 0; attempt < 20 &&
         !mainBlocked && !backgroundBlocked; attempt++) {
      mainBlocked = %WaitUntilBlocked(mainSyncPoint, 250);
      if (!mainBlocked) {
        backgroundBlocked = %WaitUntilBlocked(backgroundSyncPoint, 250);
      }
    }
    print('MAIN_MARKER_BLOCKED=' + mainBlocked);
    print('BACKGROUND_MARKER_BLOCKED=' + backgroundBlocked);
    if (!mainBlocked && !backgroundBlocked) {
      %Resume(mainSyncPoint);
      %Resume(backgroundSyncPoint);
      postMessage('syncpoint-not-reached');
      return;
    }

    const flags = workerMemory.getUint32(page, true);
    const changed = (flags & kFlag) !== 0;
    if (changed) {
      workerMemory.setUint32(page, flags & ~kFlag, true);
    }

    %Resume(mainSyncPoint);
    %Resume(backgroundSyncPoint);
    postMessage(
        changed
            ? (mainBlocked ? 'main-marker-candidate-flag-cleared'
                           : 'background-marker-candidate-flag-cleared')
            : 'page-not-a-candidate');
  };
}

const worker = new Worker(workerCode, { type: 'function' });
worker.postMessage({ page: targetPage });
const workerSandboxInfo = worker.getMessage();
assertTrue(workerSandboxInfo.ready);
assertEquals(Sandbox.base, workerSandboxInfo.sandboxBase);
assertEquals(Sandbox.byteLength, workerSandboxInfo.sandboxByteLength);
print('WORKER_SANDBOX_BASE_MATCH=' +
      (workerSandboxInfo.sandboxBase === Sandbox.base));
print('WORKER_SANDBOX_SIZE_MATCH=' +
      (workerSandboxInfo.sandboxByteLength === Sandbox.byteLength));

// Trigger major collection while the worker is synchronized with marking.
gc();
assertTrue(instances.length === kInstanceCount);
const workerResult = worker.getMessage();
worker.terminate();
print('EVACUATION_FLAG_RESULT=' + workerResult);
print('TARGET_PAGE_FLAGS_AFTER=' + flagsOf(targetPage).toString(16));

if (!workerResult.endsWith('candidate-flag-cleared')) {
  print('INCONCLUSIVE: ' + workerResult);
  quit(0);
}

// Reallocate wrappers of the same shape using the filler module. Requiring
// reuse of the exact old address prevents stale source-page contents from
// producing a false pass just because the evacuated object bytes remain intact.
let oldTargetAddressReuseCount = 0;
let reusedReplacement = null;
for (let i = 0; i < kInstanceCount; i++) {
  const replacement = new WebAssembly.Instance(fillerModule, imports);
  if (Sandbox.getAddressOf(replacement) === originalTargetAddress) {
    oldTargetAddressReuseCount++;
    reusedReplacement = replacement;
    break;
  }
}
print('OLD_TARGET_ADDRESS_REUSE_COUNT=' + oldTargetAddressReuseCount);

if (oldTargetAddressReuseCount === 0 ||
    Sandbox.getAddressOf(reusedReplacement) !== originalTargetAddress) {
  print('INCONCLUSIVE: evacuated target address was not stably reused');
  quit(0);
}

const reusedFrame = wasmFrame(getStack(reusedReplacement));
if (Sandbox.getAddressOf(reusedReplacement) !== originalTargetAddress) {
  print('INCONCLUSIVE: replacement moved while validating source-address reuse');
  quit(0);
}
assertEquals(fillerWasmFrame, reusedFrame);

const postGcStack = getStack(targetInstance);
if (Sandbox.getAddressOf(reusedReplacement) !== originalTargetAddress) {
  print('INCONCLUSIVE: source address changed during target stack validation');
  quit(0);
}
assertEquals(targetWasmFrame, wasmFrame(postGcStack));
print('PASS: backlink preserved the target Wasm identity after source-address reuse');
