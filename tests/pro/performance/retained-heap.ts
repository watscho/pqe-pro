import { executeQualificationFile as execute } from "../../../scripts/qualification/docker-host.mjs";
import { z } from "zod";
import type { RuntimeBinding } from "../../../src/execution/application/distributed-ports.ts";
import { runtimeArtifacts } from "../runtime-artifacts.ts";

export const retainedHeapProgram = `
import { get } from 'node:http';
const fail = () => { process.stderr.write('RETAINED_HEAP_INSPECTOR_FAILED\\n'); process.exitCode=2; };
try {
  const targets = await new Promise((resolve,reject) => {
    const req=get('http://127.0.0.1:9229/json/list',response => {
      let body='';
      response.setEncoding('utf8');
      response.on('data',chunk=>{body+=chunk;if(body.length>8192){req.destroy();reject(new Error('LIMIT'));}});
      response.on('end',()=>{try{resolve(JSON.parse(body));}catch{reject(new Error('FORMAT'));}});
      response.on('error',reject);
    });
    req.setTimeout(2000,()=>req.destroy(new Error('TIMEOUT')));
    req.on('error',reject);
  });
  if(!Array.isArray(targets)||targets.length!==1||typeof targets[0]?.webSocketDebuggerUrl!=='string'){throw new Error('TARGET');}
  const endpoint=new URL(targets[0].webSocketDebuggerUrl);
  if(endpoint.protocol!=='ws:'||endpoint.hostname!=='127.0.0.1'||endpoint.port!=='9229'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||!/^[a-f0-9-]{1,64}$/u.test(endpoint.pathname.slice(1))){throw new Error('TARGET');}
  const heap=await new Promise((resolve,reject)=>{
    const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
    const timer=setTimeout(()=>{socket.close();reject(new Error('TIMEOUT'));},4000);
    socket.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('SOCKET'));});
    socket.addEventListener('open',()=>socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:'(()=>{if(typeof global.gc!=="function"){throw new Error("GC_UNAVAILABLE")}global.gc();global.gc();return process.memoryUsage().heapUsed})()',returnByValue:true}})));
    socket.addEventListener('message',event=>{
      if(typeof event.data!=='string'||event.data.length>8192){socket.close();clearTimeout(timer);reject(new Error('MESSAGE'));return;}
      try{const reply=JSON.parse(event.data);if(reply.id===1){const value=reply.result?.result?.value;clearTimeout(timer);socket.close();if(!Number.isSafeInteger(value)||value<0){reject(new Error('VALUE'));}else{resolve(value);}}}catch{clearTimeout(timer);socket.close();reject(new Error('REPLY'));}
    });
  });
  process.stdout.write(JSON.stringify({heapUsedBytes:heap,garbageCollections:2})+'\\n');
}catch{fail();}
`;

/** The caller must independently establish quiescence immediately before every invocation. */
export async function retainedHeap(binding: RuntimeBinding, phase: "baseline" | "final") {
  z.uuid().parse(binding.generation);
  const selected = (await runtimeArtifacts()).worker;
  if (binding.artifactHash !== selected.artifactHash) {
    throw new Error("INSPECTOR_CANDIDATE_ARTIFACT_MISMATCH");
  }
  const raw: unknown = JSON.parse(
    (await execute("docker", ["inspect", binding.containerId], { maxBuffer: 65536, timeout: 3000 }))
      .stdout,
  );
  const inspected = z
    .array(
      z.object({
        Id: z.literal(binding.containerId),
        Image: z.literal(selected.image),
        Config: z.object({ Cmd: z.array(z.string()), Labels: z.record(z.string(), z.string()) }),
        HostConfig: z.object({
          PortBindings: z.record(z.string(), z.unknown()),
          Memory: z.literal(805306368),
          NanoCpus: z.literal(1500000000),
        }),
        State: z.object({ Running: z.literal(true) }),
      }),
    )
    .length(1)
    .parse(raw)[0];
  if (!inspected) {
    throw new Error("OWNED_INSPECTOR_CONTAINER_MISSING");
  }
  if (
    inspected.Config.Labels["org.pqe.project"] !== "progressive-query-engine" ||
    inspected.Config.Labels["org.pqe.generation"] !== binding.generation ||
    inspected.Config.Labels["org.pqe.artifact"] !== binding.artifactHash ||
    !inspected.Config.Cmd.includes("--expose-gc") ||
    !inspected.Config.Cmd.includes("--inspect=127.0.0.1:9229") ||
    Object.keys(inspected.HostConfig.PortBindings).some((port) => port !== "4434/tcp")
  ) {
    throw new Error("OWNED_QUIESCENT_INSPECTOR_GUARD");
  }
  const output = await execute(
    "docker",
    ["exec", binding.containerId, "node", "--input-type=module", "-e", retainedHeapProgram],
    { timeout: 8000, maxBuffer: 16384 },
  );
  if (output.stderr.trim()) {
    throw new Error("INSPECTOR_DIAGNOSTIC_FAILURE");
  }
  const value: unknown = JSON.parse(output.stdout);
  return {
    phase,
    generation: binding.generation,
    ...z
      .strictObject({
        heapUsedBytes: z.number().int().nonnegative(),
        garbageCollections: z.literal(2),
      })
      .parse(value),
  };
}
