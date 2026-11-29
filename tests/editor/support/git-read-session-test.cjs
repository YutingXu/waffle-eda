"use strict";

const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {test} = require("node:test");
const gitReader = require("./git-read-session.cjs");

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"waffle-picker-transport-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  return root;
}

test("a busy session falls back once and keeps serving live history", async t => {
  const root = await workspace(t), project = path.join(root,"Board.waffle");
  const helper = path.resolve(__dirname,"../../../native/git_head.py");
  const git = (...args) => execFileSync("git",["-C",root,"-c","user.name=Fixture",
    "-c","user.email=fixture@example.invalid","-c","commit.gpgSign=false",...args]);
  await fs.writeFile(project,JSON.stringify({kind:"project",formatVersion:"2.0",id:"board",name:"Board"})+"\n");
  git("init","-q","-b","main");
  git("add",".");
  git("commit","-qm","Initial board");
  const reader = gitReader(helper,project);
  try {
    await assert.rejects(reader.read("createBranch"), /Unexpected fixture query/);
    const [refs,lookup] = await Promise.all([reader.read("refs"),reader.read("log", {search:"Initial"})]);
    assert.equal(refs.startedSession,true);
    assert.equal(lookup.transport,"one-shot");
    assert.equal(lookup.value.commits[0].revision,refs.value.head);
    await assert.rejects(reader.read("refs",{extra:true}), /Git query/);
    git("commit","--allow-empty","-qm","A new revision");
    const fresh = await reader.read("log", {search:"new revision"});
    assert.equal(fresh.transport,"session");
    assert.equal(fresh.startedSession,false);
    assert.notEqual(fresh.value.head,refs.value.head);
    assert.equal(fresh.value.commits[0].revision,fresh.value.head);
  } finally { await reader.close(); }
});

test("framing faults use the bounded one-shot read and cleanup terminates a held session", async t => {
  const root = await workspace(t);
  for (const [name, response] of Object.entries({
    truncated:"sys.stdout.buffer.write(b'+{}')",
    malformed:"sys.stdout.buffer.write(b'+invalid\\n')",
    extraFrame:"sys.stdout.buffer.write(b'+{}\\n+{}\\n')",
    nonASCII:"sys.stdout.buffer.write(b'+\\xff\\n')",
    tooLarge:"sys.stdout.buffer.write(b'+')\n    for _ in range(1025):\n        sys.stdout.buffer.write(b'x' * 65536)"
  })) {
    const helper = path.join(root,name+".py");
    await fs.writeFile(helper,`import sys
if '--read-session' in sys.argv:
    sys.stdin.buffer.readline()
    ${response}
else:
    print('{"oneShot":true}')
`);
    const reader = gitReader(helper,root);
    try {
      const fallback = await reader.read("refs");
      assert.equal(fallback.transport,"one-shot",name);
      assert.deepEqual(fallback.value,{oneShot:true},name);
    } finally { await reader.close(); }
  }
  const helper = path.join(root,"held.py");
  await fs.writeFile(helper,"import sys,time\nsys.stdin.buffer.readline()\ntime.sleep(30)\n");
  const reader = gitReader(helper,root);
  const pending = assert.rejects(reader.read("refs"), /fixture Git grant closed/);
  await reader.close();
  await pending;
  await assert.rejects(reader.read("refs"), /fixture Git grant closed/);
});
