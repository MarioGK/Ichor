/** Real Git remote helper against a park-only relay. Never grant fetch access. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
const home = mkdtempSync(join(tmpdir(),"park-advert-"))
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const { parkCommands } = await import("../../src/park.ts")
const oid = "a".repeat(40), other = "b".repeat(40), ref = "refs/ichor/parked/example"
const packet = (line: string) => (line.length + 4).toString(16).padStart(4,"0") + line
let denied = false, reads = 0, forbidden = 0
const server = Bun.serve({port:0,hostname:"127.0.0.1",fetch(req) {
  if (req.method !== "GET" || new URL(req.url).search !== "?service=git-receive-pack") {
    forbidden++
    return new Response(null,{status:403})
  }
  if (req.headers.get("Authorization") !== "Basic " + btoa("ichor:fixture"))
    return new Response(null,{status:401,headers:{"WWW-Authenticate":'Basic realm="Test"'}})
  reads++
  if (denied) return new Response(null,{status:403})
  return new Response(packet("# service=git-receive-pack\n")+"0000"+packet(oid+" "+ref+"\0report-status\n")+
    packet(other+" refs/heads/main\n")+"0000",{headers:{"content-type":"application/x-git-receive-pack-advertisement"}})
}})
try {
  const relay = server.url.origin+"/relay/git/fixture/demo"
  const env = {PATH:process.env.PATH,HOME:home,RELAY:relay,ICHOR_ORIGIN:server.url.origin,PARK_TOKEN:"fixture",GIT_TERMINAL_PROMPT:"0"}
  assert.equal(Bun.spawnSync(["git","init","-q"],{cwd:home,env}).exitCode,0)
  assert.equal(Bun.spawnSync(["git","remote","add","origin",relay],{cwd:home,env}).exitCode,0)
  const probe = async (args: string) => {
    const p = Bun.spawn(["bash","-c",parkCommands+"\npark_refs "+args],{cwd:home,env,stdout:"pipe",stderr:"pipe"})
    return { code:await p.exited, out:(await new Response(p.stdout).text()).trim() }
  }
  assert.deepEqual(await probe(ref),{code:0,out:oid+"\t"+ref})
  assert.deepEqual(await probe("refs/ichor/parked/missing"),{code:0,out:""})
  assert.deepEqual(await probe("'refs/heads/*' 'refs/ichor/parked/writer-*'"),{code:0,out:other+"\trefs/heads/main"})
  denied = true
  assert.notEqual((await probe(ref)).code,0)
  assert.equal(forbidden,0)
  assert.equal(reads,4)
  console.log("Backup refs verified from push advertisements only. Denied access stayed distinct from a missing ref.")
} finally {
  server.stop(true)
  rmSync(home,{recursive:true,force:true})
}
