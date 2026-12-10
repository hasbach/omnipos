// USB/Windows-queue raw printing: the WritePrinter C# helper is compiled once into a hash-named
// DLL and later jobs only load it (no per-job csc.exe compile). These tests never start
// PowerShell — spawn is replaced with a fake process.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { sendToPrinter, rawPrintDeps, planRawPrintJob, rawPrintHash } from "../server/printing/transport.js";

const isWin = process.platform === "win32";

test("planRawPrintJob compiles to a temp DLL only when the cached DLL is missing", () => {
  const cacheDir = path.join("C:", "cache");
  const first = planRawPrintJob({ printerName: "POS-80", dataPath: "d.bin", cacheDir, dllExists: false, id: "abc", hash: "h1" });
  assert.equal(first.dllPath, path.join(cacheDir, "omnipos-rawprint-h1.dll"));
  assert.equal(first.scriptPath, path.join(cacheDir, "omnipos-rawprint-h1.ps1"));
  assert.equal(first.compilePath, path.join(cacheDir, "omnipos-rawprint-h1.abc.tmp.dll"));
  assert.deepEqual(first.args.slice(-8), [
    "-PrinterName", "POS-80", "-DataPath", "d.bin", "-DllPath", first.dllPath, "-CompilePath", first.compilePath,
  ]);

  const later = planRawPrintJob({ printerName: "POS-80", dataPath: "d.bin", cacheDir, dllExists: true, id: "def", hash: "h1" });
  assert.equal(later.compilePath, null);
  assert.ok(!later.args.includes("-CompilePath"));
  assert.equal(later.dllPath, first.dllPath);
});

test("a helper source change gets a new DLL name", () => {
  assert.match(rawPrintHash(), /^[0-9a-f]{16}$/);
  assert.equal(rawPrintHash("a"), rawPrintHash("a"));
  assert.notEqual(rawPrintHash("a"), rawPrintHash("b"));
  const a = planRawPrintJob({ printerName: "P", dataPath: "d", cacheDir: "c", dllExists: true, id: "1", hash: rawPrintHash("a") });
  const b = planRawPrintJob({ printerName: "P", dataPath: "d", cacheDir: "c", dllExists: true, id: "1", hash: rawPrintHash("b") });
  assert.notEqual(a.dllPath, b.dllPath);
});

function fakeSpawn(calls: string[][], behave: (proc: any, args: string[]) => void) {
  return ((_cmd: string, args: string[]) => {
    calls.push(args);
    const proc: any = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = () => { proc.killed = true; return true; };
    setImmediate(() => behave(proc, args));
    return proc;
  }) as any;
}

const argAfter = (args: string[], flag: string) => {
  const i = args.indexOf(flag);
  return i === -1 ? null : args[i + 1];
};

test("first job compiles the DLL, later jobs reuse it, failures still reject", { skip: !isWin && "Windows-only path" }, async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "omnipos-rawprint-test-"));
  const origSpawn = rawPrintDeps.spawn;
  const origCacheDir = rawPrintDeps.cacheDir;
  t.after(() => {
    rawPrintDeps.spawn = origSpawn;
    rawPrintDeps.cacheDir = origCacheDir;
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  rawPrintDeps.cacheDir = () => cacheDir;
  const printer = { connection: "usb" as const, address: "POS-80", name: "Front" };
  const calls: string[][] = [];

  // Job 1: no DLL yet -> compile requested; the fake helper "compiles" by creating the temp DLL
  // and renaming it into place, as the PowerShell script does.
  rawPrintDeps.spawn = fakeSpawn(calls, (proc, args) => {
    const tmp = argAfter(args, "-CompilePath")!;
    fs.writeFileSync(tmp, "dll");
    fs.renameSync(tmp, argAfter(args, "-DllPath")!);
    proc.emit("close", 0);
  });
  await sendToPrinter(printer, Buffer.from([0x1b, 0x40]));
  const job1 = calls[0];
  const scriptPath = argAfter(job1, "-File")!;
  const dllPath = argAfter(job1, "-DllPath")!;
  assert.equal(path.dirname(scriptPath), cacheDir);
  assert.equal(path.basename(dllPath), `omnipos-rawprint-${rawPrintHash()}.dll`);
  assert.ok(argAfter(job1, "-CompilePath"), "first job asks the helper to compile");
  const script = fs.readFileSync(scriptPath, "utf8");
  assert.match(script, /-OutputAssembly \$CompilePath/);
  assert.match(script, /Add-Type -Path \$DllPath/);
  assert.match(script, /public class OmniPosRawPrint/);
  assert.ok(fs.existsSync(dllPath));
  assert.ok(!fs.existsSync(argAfter(job1, "-DataPath")!), "temp data file removed");

  // Job 2: DLL cached -> no compile, same static script.
  rawPrintDeps.spawn = fakeSpawn(calls, (proc) => proc.emit("close", 0));
  await sendToPrinter(printer, Buffer.from([0x0a]));
  assert.equal(argAfter(calls[1], "-CompilePath"), null);
  assert.equal(argAfter(calls[1], "-File"), scriptPath);
  assert.equal(argAfter(calls[1], "-DllPath"), dllPath);

  // Non-zero exit still rejects with the helper's stderr (client falls back to browser print).
  rawPrintDeps.spawn = fakeSpawn(calls, (proc) => {
    proc.stderr.emit("data", Buffer.from("Failed to send data to printer 'POS-80' (Win32 error 1801)."));
    proc.emit("close", 1);
  });
  await assert.rejects(sendToPrinter(printer, Buffer.from([0x0a])), /Win32 error 1801/);
  assert.ok(!fs.existsSync(argAfter(calls[2], "-DataPath")!), "temp data file removed on failure");
});

test("a hung helper is killed and rejected after 15 s", { skip: !isWin && "Windows-only path" }, async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "omnipos-rawprint-test-"));
  const origSpawn = rawPrintDeps.spawn;
  const origCacheDir = rawPrintDeps.cacheDir;
  t.after(() => {
    mock.timers.reset();
    rawPrintDeps.spawn = origSpawn;
    rawPrintDeps.cacheDir = origCacheDir;
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  rawPrintDeps.cacheDir = () => cacheDir;
  let proc: any;
  rawPrintDeps.spawn = ((..._a: any[]) => {
    proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => { proc.killed = true; return true; };
    return proc;
  }) as any;

  mock.timers.enable({ apis: ["setTimeout"] });
  const pending = sendToPrinter({ connection: "usb", address: "POS-80", name: "Front" }, Buffer.from([0x0a]));
  mock.timers.tick(15000);
  await assert.rejects(pending, /Timed out sending data to the printer/);
  assert.equal(proc.killed, true);
});
