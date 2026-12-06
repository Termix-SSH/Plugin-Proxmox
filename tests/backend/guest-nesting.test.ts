import { describe, expect, it } from "vitest";
import { createMockCtx } from "@termix-ssh/plugin-sdk/testing";
import type {
  PluginContext,
  PluginHostRecord,
  PluginHosts,
} from "@termix-ssh/plugin-sdk/backend";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import manifestJson from "../../manifest.json";
import {
  canNest,
  discoveredNodes,
  findNodeHosts,
  guestPlacement,
  parseClusterNodes,
  readNodes,
  writeGuestHost,
  type GuestHostInput,
} from "../../src/backend/guest-nesting.js";
import {
  importGuestHosts,
  parseProxmoxConfig,
  writeSyncedGuests,
  type ProxmoxGuest,
} from "../../src/backend/routes.js";

const manifest = manifestJson as unknown as PluginManifest;
const REFUSED =
  "ctx.hosts does not take parentHostId; host settings go in pluginSettings, keyed by the plugin that declares them";

/**
 * A mock ctx whose ctx.hosts behaves like Termix 26.12.1: it stores the
 * parent (a parent clears the folder) and the plugin's own host settings.
 * With nesting false it hands parentHostId to the SDK 2.12.0 mock, which
 * refuses it the way an older core does.
 */
function setup(nesting = true) {
  const mock = createMockCtx({
    sandbox: true,
    pluginId: manifest.id,
    manifest,
    capabilities: manifest.capabilities,
    actor: "user-1",
  });
  const base = mock.ctx;
  const writes: Array<{ hostId: number | null; input: GuestHostInput }> = [];
  const finish = async (
    record: PluginHostRecord | null,
    input: GuestHostInput,
  ) => {
    if (!record) return null;
    if (typeof input.parentHostId === "number") {
      record.parentHostId = input.parentHostId;
      record.folder = null;
    } else if (input.parentHostId === null) {
      record.parentHostId = null;
    }
    const own = (
      input.pluginSettings as Record<string, Record<string, unknown>>
    )?.[manifest.id]?.proxmoxConfig;
    if (own !== undefined) {
      await base.settings.setHost(record.id, "proxmoxConfig", own);
    }
    return record;
  };
  const strip = (input: GuestHostInput) => {
    if (!nesting) return input;
    const { parentHostId: _parent, ...rest } = input;
    return rest;
  };
  const hosts: PluginHosts = {
    ...base.hosts,
    create: async (input) => {
      writes.push({ hostId: null, input });
      return (await finish(
        await base.hosts.create(strip(input) as never),
        input,
      ))!;
    },
    update: async (hostId, input) => {
      writes.push({ hostId, input });
      return finish(await base.hosts.update(hostId, strip(input)), input);
    },
  };
  const ctx = { ...base, hosts } as PluginContext;
  const host = (name: string, ip: string, extra: GuestHostInput = {}) =>
    ctx.hosts.create({
      name,
      ip,
      port: 22,
      username: "root",
      authType: "password",
      ...extra,
    } as never);
  const byName = async (name: string) =>
    (await ctx.hosts.listOwned()).find((h) => h.name === name)!;
  return { ctx, writes, host, byName };
}

const guest = (vmid: number, node: string): ProxmoxGuest => ({
  name: `guest-${vmid}`,
  vmid,
  type: "qemu",
  node,
  status: "running",
  ip: `10.0.1.${vmid - 100}`,
  connectionType: "ssh",
  enableDocker: false,
});

const NODES = [
  { name: "pve1", ip: "10.0.0.1", local: true },
  { name: "pve2", ip: "10.0.0.2", local: false },
  { name: "pve3", ip: "10.0.0.3", local: false },
];

const emptyResult = () => ({
  created: 0,
  updated: 0,
  markedMissing: 0,
  skipped: 0,
  errors: [] as string[],
});

async function sync(
  ctx: PluginContext,
  sourceHostId: number,
  guests: ProxmoxGuest[],
  config: Record<string, unknown> = { nestUnderNode: true },
) {
  const result = emptyResult();
  await writeSyncedGuests(
    ctx,
    sourceHostId,
    {
      host: { name: "pve1" },
      guests,
      credentialId: null,
      jumpHosts: null,
      config: parseProxmoxConfig(config),
      clusterName: "lab",
      nodes: NODES,
    },
    result,
  );
  return result;
}

describe("cluster nodes", () => {
  it("reads the nodes from the cluster status", () => {
    const json = JSON.stringify([
      { type: "cluster", name: "lab" },
      { type: "node", name: "pve1", ip: "10.0.0.1", local: 1 },
      { type: "node", name: "pve2", ip: "", local: 0 },
    ]);
    expect(parseClusterNodes(json)).toEqual([
      { name: "pve1", ip: "10.0.0.1", local: true },
      { name: "pve2", ip: null, local: false },
    ]);
    expect(parseClusterNodes("not json")).toEqual([]);
  });

  it("falls back to the node resources on a single node", () => {
    expect(
      discoveredNodes([], [{ type: "node", node: "solo" }, { type: "qemu" }]),
    ).toEqual([{ name: "solo", ip: null, local: true }]);
  });

  it("keeps only well formed nodes from a request", () => {
    expect(
      readNodes([
        { name: "pve1", ip: "10.0.0.1", local: true },
        { ip: "10.0.0.9" },
        "pve2",
      ]),
    ).toEqual([{ name: "pve1", ip: "10.0.0.1", local: true }]);
    expect(readNodes("nope")).toEqual([]);
  });

  it("finds each node's host by address or name and skips guests", () => {
    const hosts = [
      { id: 1, ip: "10.0.0.1" },
      { id: 2, ip: "pve2.lan" },
      { id: 3, ip: "10.0.0.3" },
      { id: 4, ip: "10.0.0.3" },
      { id: 5, ip: "10.0.0.4" },
    ];
    const found = findNodeHosts({
      nodes: [
        { name: "pve1", ip: "10.0.0.1", local: true },
        { name: "pve2", ip: null, local: false },
        { name: "pve3", ip: "10.0.0.3", local: false },
        { name: "pve4", ip: "10.0.0.4", local: false },
      ],
      hosts,
      sourceHostId: 9,
      guestHostIds: new Set([5]),
      proxmoxHostIds: new Set([4]),
    });
    // The Proxmox host itself is not owned here, so pve1 matches by address.
    expect(Object.fromEntries(found)).toEqual({ pve1: 1, pve2: 2, pve3: 4 });
  });
});

describe("guestPlacement", () => {
  const base = {
    wantedFolder: "lab",
    managedFolders: ["lab", "pve1"],
    nest: true,
    nodeHostIds: new Set([1, 2]),
    nodeHostId: 2,
    nestedUnder: null,
  };

  it("leaves a folder or parent the user picked", () => {
    expect(
      guestPlacement({ ...base, current: { folder: "Databases" } }).write,
    ).toEqual({});
    expect(
      guestPlacement({ ...base, current: { parentHostId: 7 } }).write,
    ).toEqual({});
  });

  it("nests a guest in a sync folder and follows its node", () => {
    expect(guestPlacement({ ...base, current: { folder: "lab" } })).toEqual({
      write: { parentHostId: 2 },
      nestedUnder: 2,
    });
    expect(
      guestPlacement({ ...base, current: { parentHostId: 2 }, nestedUnder: 2 }),
    ).toEqual({ write: {}, nestedUnder: 2 });
  });

  it("puts a guest it nested back in the folder when nesting is off", () => {
    expect(
      guestPlacement({
        ...base,
        nest: false,
        current: { parentHostId: 1 },
        nestedUnder: 1,
      }).write,
    ).toEqual({ folder: "lab", parentHostId: null });
    expect(
      guestPlacement({ ...base, nest: false, current: { parentHostId: 1 } })
        .write,
    ).toEqual({});
  });
});

describe("writeSyncedGuests nesting", () => {
  it("nests guests under their node's host and stops writing once placed", async () => {
    const { ctx, host, byName } = setup();
    const pve1 = await host("pve1", "10.0.0.1");
    const pve2 = await host("pve2", "10.0.0.2");
    const first = await sync(ctx, pve1.id, [
      guest(101, "pve1"),
      guest(102, "pve2"),
      guest(103, "pve9"),
    ]);
    expect(first.created).toBe(3);
    expect(await byName("guest-101")).toMatchObject({
      parentHostId: pve1.id,
      folder: null,
    });
    expect(await byName("guest-102")).toMatchObject({
      parentHostId: pve2.id,
      folder: null,
    });
    // pve9 is not one of the user's hosts.
    expect(await byName("guest-103")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });
    const config = await ctx.settings.getHost<Record<string, unknown>>(
      (await byName("guest-102")).id,
      "proxmoxConfig",
    );
    expect(config?.source).toMatchObject({ nestedUnder: pve2.id });

    const again = await sync(ctx, pve1.id, [
      guest(101, "pve1"),
      guest(102, "pve2"),
      guest(103, "pve9"),
    ]);
    expect(again).toMatchObject({ created: 0, updated: 0, skipped: 3 });
  });

  it("moves a guest to its new node's host when it migrates", async () => {
    const { ctx, host, byName } = setup();
    const pve1 = await host("pve1", "10.0.0.1");
    const pve3 = await host("pve3", "10.0.0.3");
    await sync(ctx, pve1.id, [guest(101, "pve1")]);
    const result = await sync(ctx, pve1.id, [guest(101, "pve3")]);
    expect(result.updated).toBe(1);
    const moved = await byName("guest-101");
    expect(moved.parentHostId).toBe(pve3.id);
    expect(moved.tags?.split(",")).toContain("pve3");
    expect(moved.tags?.split(",")).not.toContain("pve1");

    // A node that is not a host sends it back to the folder.
    await sync(ctx, pve1.id, [guest(101, "pve9")]);
    expect(await byName("guest-101")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });
  });

  it("keeps guests in folders when nesting is off, and undoes only its own nesting", async () => {
    const { ctx, host, byName } = setup();
    const pve1 = await host("pve1", "10.0.0.1");
    const pve2 = await host("pve2", "10.0.0.2");
    await sync(ctx, pve1.id, [guest(101, "pve1")], {});
    expect(await byName("guest-101")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });

    await sync(ctx, pve1.id, [guest(101, "pve1"), guest(102, "pve2")]);
    // The user nests 103 under its node by hand.
    await sync(ctx, pve1.id, [guest(103, "pve2")], {});
    const hand = await byName("guest-103");
    await ctx.hosts.update(hand.id, { parentHostId: pve2.id } as never);

    await sync(
      ctx,
      pve1.id,
      [guest(101, "pve1"), guest(102, "pve2"), guest(103, "pve2")],
      {},
    );
    expect(await byName("guest-101")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });
    expect(await byName("guest-102")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });
    expect((await byName("guest-103")).parentHostId).toBe(pve2.id);
  });

  it("leaves a guest the user put in a folder or under another host", async () => {
    const { ctx, host, byName } = setup();
    const pve1 = await host("pve1", "10.0.0.1");
    const db = await host("db-box", "10.0.9.9");
    await sync(ctx, pve1.id, [guest(101, "pve1"), guest(102, "pve1")], {});
    await ctx.hosts.update((await byName("guest-101")).id, {
      folder: "Databases",
    });
    await ctx.hosts.update((await byName("guest-102")).id, {
      parentHostId: db.id,
    } as never);
    const result = await sync(ctx, pve1.id, [
      guest(101, "pve1"),
      guest(102, "pve1"),
    ]);
    expect(result.updated).toBe(0);
    expect(await byName("guest-101")).toMatchObject({
      folder: "Databases",
      parentHostId: null,
    });
    expect((await byName("guest-102")).parentHostId).toBe(db.id);
  });

  it("takes over a guest nested by hand under the node it left", async () => {
    const { ctx, host, byName } = setup();
    const pve1 = await host("pve1", "10.0.0.1");
    const pve2 = await host("pve2", "10.0.0.2");
    await sync(ctx, pve1.id, [guest(101, "pve1")], {});
    await ctx.hosts.update((await byName("guest-101")).id, {
      parentHostId: pve1.id,
    } as never);
    await sync(ctx, pve1.id, [guest(101, "pve2")]);
    expect((await byName("guest-101")).parentHostId).toBe(pve2.id);
  });

  it("never nests a guest under a host that sits under it", async () => {
    const { ctx, host, byName } = setup();
    const pve1 = await host("pve1", "10.0.0.1");
    await sync(ctx, pve1.id, [guest(101, "pve1")], {});
    const g = await byName("guest-101");
    await host("pve2", "10.0.0.2", { parentHostId: g.id });
    await sync(ctx, pve1.id, [guest(101, "pve2")]);
    expect(await byName("guest-101")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });
  });

  it("falls back to folders on a core that refuses parentHostId", async () => {
    const { ctx, host, byName } = setup(false);
    const pve1 = await host("pve1", "10.0.0.1");
    await host("pve2", "10.0.0.2");
    const result = await sync(ctx, pve1.id, [
      guest(101, "pve1"),
      guest(102, "pve2"),
    ]);
    expect(result).toMatchObject({ created: 2, errors: [] });
    expect(await byName("guest-101")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });
    expect(await byName("guest-102")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });
    expect(canNest(ctx.hosts)).toBe(false);
  });
});

describe("importGuestHosts nesting", () => {
  const entry = (vmid: number, node: string, sourceHostId: number) => ({
    name: `guest-${vmid}`,
    ip: `10.0.1.${vmid - 100}`,
    port: 22,
    username: "root",
    authType: "password",
    folder: "lab",
    pluginSettings: {
      proxmox: {
        proxmoxConfig: {
          source: { source: "proxmox", sourceHostId, node, vmid, type: "qemu" },
        },
      },
    },
  });

  it("nests new guests under their node's host when nesting is on", async () => {
    const { ctx, host, byName } = setup();
    const pve1 = await host("pve1", "10.0.0.1");
    const pve2 = await host("pve2", "10.0.0.2");
    await ctx.settings.setHost(pve1.id, "proxmoxConfig", {
      nestUnderNode: true,
    });
    const result = await importGuestHosts(
      ctx,
      [entry(101, "pve2", pve1.id), entry(102, "pve9", pve1.id)],
      NODES,
    );
    expect(result).toMatchObject({ success: 2, failed: 0 });
    expect(await byName("guest-101")).toMatchObject({
      parentHostId: pve2.id,
      folder: null,
    });
    expect(await byName("guest-102")).toMatchObject({
      parentHostId: null,
      folder: "lab",
    });
    const config = await ctx.settings.getHost<Record<string, unknown>>(
      (await byName("guest-101")).id,
      "proxmoxConfig",
    );
    expect(config?.source).toMatchObject({ nestedUnder: pve2.id });
  });

  it("keeps the folder when nesting is off or the core is older", async () => {
    for (const nesting of [true, false]) {
      const { ctx, host, byName } = setup(nesting);
      const pve1 = await host("pve1", "10.0.0.1");
      await host("pve2", "10.0.0.2");
      await ctx.settings.setHost(pve1.id, "proxmoxConfig", {
        nestUnderNode: !nesting,
      });
      const result = await importGuestHosts(
        ctx,
        [entry(101, "pve2", pve1.id)],
        NODES,
      );
      expect(result).toMatchObject({ success: 1, failed: 0 });
      expect(await byName("guest-101")).toMatchObject({
        parentHostId: null,
        folder: "lab",
      });
    }
  });
});

describe("writeGuestHost", () => {
  it("rethrows errors that are not about parentHostId", async () => {
    const hosts = {
      create: async () => {
        throw new Error("Parent host not found");
      },
    } as unknown as PluginHosts;
    await expect(
      writeGuestHost(hosts, null, { name: "g", parentHostId: 3 }, "lab"),
    ).rejects.toThrow(/Parent host not found/);
    expect(canNest(hosts)).toBe(true);
  });

  it("writes again into the folder when the core refuses the key", async () => {
    const sent: unknown[] = [];
    const hosts = {
      update: async (_id: number, body: Record<string, unknown>) => {
        sent.push(body);
        if ("parentHostId" in body) throw new Error(REFUSED);
        return null;
      },
    } as unknown as PluginHosts;
    await writeGuestHost(hosts, 4, { name: "g", parentHostId: 3 }, "lab");
    await writeGuestHost(hosts, 4, { name: "g", parentHostId: 3 }, "lab");
    expect(sent).toEqual([
      { name: "g", parentHostId: 3 },
      { name: "g", folder: "lab" },
      { name: "g", folder: "lab" },
    ]);
  });
});
