// Opens a port on the router over UPnP, and keeps it open only while this process lives: the router is asked for two
// minutes at a time, so a crash closes it too.
//   node upnp.ts <port> [minutes, 120 unless given]     or import openPort

import { createSocket } from "node:dgram";
import { createConnection, isIPv4 } from "node:net";

const LEASE = 120; // seconds

export interface Mapping {
  /** the address the port is reachable at from outside */
  ip: string;
  port: number;
  close(): Promise<void>;
}

/** The router's description URL, by SSDP. */
function discover(): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    const done = (e?: Error, url = "") => (clearTimeout(timer), socket.close(), e ? reject(e) : resolve(url));
    const timer = setTimeout(() => done(new Error("no router here answers UPnP")), 4000);
    socket.on("error", (e) => done(e));
    socket.on("message", (m) => {
      const url = String(m).includes("InternetGatewayDevice") && /^location:\s*(\S+)/im.exec(String(m))?.[1];
      if (url) done(undefined, url);
    });
    for (const v of [1, 2])
      socket.send(["M-SEARCH * HTTP/1.1", "HOST: 239.255.255.250:1900", 'MAN: "ssdp:discover"', "MX: 2",
        `ST: urn:schemas-upnp-org:device:InternetGatewayDevice:${v}`, "", ""].join("\r\n"), 1900, "239.255.255.250");
  });
}

/** This machine's address as the router sees it. */
function localIp(router: URL): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = createConnection({ host: router.hostname, port: Number(router.port || 80), family: 4, timeout: 4000 });
    s.on("connect", () => (resolve(s.localAddress!), s.destroy()));
    s.on("timeout", () => s.destroy(new Error("the router didn't answer")));
    s.on("error", reject);
  });
}

/** Addresses nobody outside can reach: private ones, and those of a provider that shares one between customers. */
export const isPrivate = (ip: string): boolean =>
  !isIPv4(ip) || /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(ip);

/** Forward `port` on the router to `internal` (default: the same) on this machine. */
export async function openPort(port: number, { internal = port, protocol = "TCP", name = "bot-core" }: { internal?: number; protocol?: "TCP" | "UDP"; name?: string } = {}): Promise<Mapping> {
  const url = await discover();
  const xml = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
  const service = /<serviceType>(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d)<\/serviceType>[\s\S]*?<controlURL>(.*?)<\/controlURL>/.exec(xml);
  if (!service) throw new Error("the router answers UPnP but offers no port forwarding");
  const control = new URL(service[2], url);
  const client = await localIp(control);

  const call = async (action: string, args: Record<string, string | number> = {}): Promise<string> => {
    const body = Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join("");
    const res = await fetch(control, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": 'text/xml; charset="utf-8"', SOAPAction: `"${service[1]}#${action}"` },
      body: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${service[1]}">${body}</u:${action}></s:Body></s:Envelope>`,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`the router refused ${action}: ${/<errorDescription>(.*?)</.exec(text)?.[1] ?? res.status}`);
    return text;
  };

  const ip = /<NewExternalIPAddress>(.*?)</.exec(await call("GetExternalIPAddress"))?.[1] ?? "";
  if (isPrivate(ip)) throw new Error("the router has no public address of its own, so an open port couldn't be reached from outside");

  const at = { NewRemoteHost: "", NewExternalPort: port, NewProtocol: protocol };
  // Adding a mapping again renews it, but would also take over somebody else's: refuse a port that's in use.
  const taken = await call("GetSpecificPortMappingEntry", at).then(() => true, () => false);
  if (taken) throw new Error(`port ${port} is already forwarded`);
  const add = () => call("AddPortMapping", { ...at, NewInternalPort: internal, NewInternalClient: client, NewEnabled: 1, NewPortMappingDescription: name, NewLeaseDuration: LEASE });
  await add();
  const renew = setInterval(() => add().catch((e) => console.error(`couldn't renew the port: ${e.message}`)), LEASE * 750);
  return {
    ip,
    port,
    close: async () => (clearInterval(renew), void (await call("DeletePortMapping", at).catch(() => {}))),
  };
}

if (import.meta.main) {
  const [port, minutes] = [Number(process.argv[2]), Number(process.argv[3] ?? 120)];
  if (!(port > 0 && port < 65536 && minutes > 0)) {
    console.error("usage: node upnp.ts <port> [minutes]");
    process.exit(1);
  }
  const m = await openPort(port).catch((e) => (console.error(e.message), process.exit(1)));
  console.log(`${m.ip}:${m.port} is open for ${minutes} minutes, or until this process is stopped`);
  const stop = () => m.close().then(() => process.exit(0));
  setTimeout(stop, minutes * 60_000);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, stop);
}
