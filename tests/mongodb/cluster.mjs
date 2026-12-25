// Three members of a disposable replica set over TLS, for the hosted runner only.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
/** The supported versions. The images are pinned, so a new one arrives with a reviewed change. */
const images = {
  "7.0": "7.0.50@sha256:2e7d41a1f44c2298ee549ab9be485f1e09fc80864b39d55b2a738d7bd8651208",
  "8.0": "8.0.40@sha256:409c6c0c62512e19f2b24460e17d5114ed147d555ef4b782d72c902cb816c81c",
  8.3: "8.3.18@sha256:34be06c7f5c32c92e765027e9a06b6dd7765906e724a809e3e988155695bf236",
  "9.0": "9.0.9@sha256:798193aa1672bb8afd04afd2d1cca5db88e9f2f4a269215e984fbb9ecebcdee5",
};
const ports = [28001, 28002, 28003];
const secret = () => randomBytes(24).toString("hex");

export async function startCluster(version) {
  const image = `docker.io/library/mongo:${images[version] ?? ""}`;
  if (!images[version]) {
    throw new Error("Set MONGODB_VERSION to a supported version");
  }
  const docker = (args, options) =>
    execute("docker", ["--host", "unix:///var/run/docker.sock", ...args], options);
  const directory = await mkdtemp(join(tmpdir(), "pqe-mongodb-component-"));
  const file = (name) => join(directory, name);
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
  await execute("openssl", [...request, "-keyout", file("key.pem"), "-out", file("ca.pem")]);
  const ca = await readFile(file("ca.pem"), "utf8");
  await writeFile(file("server.pem"), (await readFile(file("key.pem"), "utf8")) + ca);
  await writeFile(file("keyfile"), randomBytes(48).toString("base64"));
  await chmod(file("server.pem"), 0o400);
  await chmod(file("keyfile"), 0o400);
  // The user of the image. mongod refuses secrets that another user can read.
  await execute("sudo", ["chown", "-R", "999:999", directory]);

  const root = secret();
  const names = ports.map((port) => `pqe-mongodb-${String(port)}`);
  const settings = (port) =>
    `--port ${String(port)} --bind_ip 127.0.0.1 --replSet rs0 --keyFile /tls/keyfile ` +
    "--tlsMode requireTLS --tlsCertificateKeyFile /tls/server.pem --tlsCAFile /tls/ca.pem " +
    "--tlsAllowConnectionsWithoutCertificates";
  for (const [index, port] of ports.entries()) {
    // Only the first member creates the administrator; the others receive it by replication.
    const first = index === 0;
    await docker(
      [
        ...["run", "--detach", "--network", "host", "--name", names[index]],
        ...["--mount", `type=bind,source=${directory},target=/tls,readonly`],
        ...(first
          ? ["--env", "MONGO_INITDB_ROOT_USERNAME", "--env", "MONGO_INITDB_ROOT_PASSWORD"]
          : ["--entrypoint", "bash"]),
        image,
        ...(first
          ? settings(port).split(" ")
          : ["-c", `exec gosu mongodb mongod ${settings(port)}`]),
      ],
      {
        env: {
          ...process.env,
          MONGO_INITDB_ROOT_USERNAME: "root",
          MONGO_INITDB_ROOT_PASSWORD: root,
        },
      },
    );
  }

  /** Runs a script as the administrator and returns what it passes to `reply`. */
  async function shell(index, script) {
    const child = docker([
      ...["exec", "--interactive", names[index], "mongosh", "--quiet", "--port"],
      ...[String(ports[index]), "--tls", "--tlsAllowInvalidCertificates"],
    ]);
    child.child.stdin.end(
      `db.getSiblingDB("admin").auth("root", "${root}");\n` +
        `var reply = (value) => print("REPLY=" + EJSON.stringify(value));\n${script}\n`,
    );
    const { stdout } = await child;
    const line = stdout.split("REPLY=")[1]?.split("\n")[0];
    return line === undefined ? undefined : JSON.parse(line);
  }
  /** The index of the primary, as soon as there is one. */
  async function primary(timeoutMs = 60_000) {
    for (const end = performance.now() + timeoutMs; performance.now() < end;) {
      for (const index of ports.keys()) {
        const found = await shell(index, "reply(db.hello().isWritablePrimary)").catch(() => false);
        if (found === true) {
          return index;
        }
      }
      await delay(100);
    }
    throw new Error("The replica set has no primary");
  }

  const members = ports.map((port, _id) => ({ _id, host: `localhost:${String(port)}` }));
  let ready = false;
  for (let attempt = 0; attempt < 60 && !ready; attempt++) {
    await shell(0, `rs.initiate({ _id: "rs0", members: ${JSON.stringify(members)} })`).catch(
      () => undefined,
    );
    const states = "rs.status().members.filter((m) => m.state === 1 || m.state === 2).length";
    ready = (await shell(0, `reply(${states})`).catch(() => 0)) === ports.length;
    if (!ready) {
      await delay(1000);
    }
  }
  if (!ready) {
    throw new Error("The replica set did not start");
  }
  return {
    ca,
    hosts: ports.map((port) => `localhost:${String(port)}`),
    secret,
    shell,
    primary,
    /** A planned end, with the time that mongod takes for it. */
    stop: (index) => docker(["stop", "--time", "40", names[index]]),
    kill: (index) => docker(["kill", names[index]]),
    remove: () => docker(["rm", "--force", ...names]),
  };
}
