import { afterEach, describe, expect, test } from "bun:test";
import type { NodeView } from "@backend/models/node.js";
import { SettingsNodesSection } from "../../../components/settings/nodes-section.js";
import { Loadable } from "../../../helpers/loadable.js";
import { NodesStore } from "../../../models/stores/nodes-store.js";
import { mockFetch, restoreFetch } from "../../helpers/mock-fetch.js";
import { clickButton, templateToString } from "../../helpers/lit-template.js";
import { setConfirmHostForTesting, type ConfirmOptions } from "../../../ui/confirm-dialog.js";
import { setInputHostForTesting, type InputRequest } from "../../../ui/input-dialog.js";

const originalLocation = globalThis.location;

const localNode: NodeView = { id: "internal", name: "Internal", connected: true, paired: false, hostname: null, pairedAt: null, revokedAt: null, memoryLimitBytes: null, sources: [], build: null, failure: null };
const laptop: NodeView = { id: "laptop", name: "Laptop", connected: true, paired: true, hostname: "laptop.local", pairedAt: "2026-10-01T09:00:00.000Z", revokedAt: null, memoryLimitBytes: null, sources: [], build: null, failure: null };
const build = (status: "current" | "outdated" | "updating") => ({ id: "a".repeat(64), status });
const source = (id: number) => ({ id, path: `/srv/project-${id}`, projects: [{ id, name: `Project ${id}` }] });
const pairingCode = { id: 7, code: "single-use-code", expiresAt: "2026-10-08T12:10:00.000Z" };

afterEach(() => {
  restoreFetch();
  setConfirmHostForTesting(null);
  setInputHostForTesting(null);
  Reflect.set(globalThis, "location", originalLocation);
});

/** The section's text as a user reads it: markup stripped, whitespace collapsed. */
function visibleText(section: SettingsNodesSection): string {
  return templateToString(section.render()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function sectionListing(nodes: NodeView[]): SettingsNodesSection {
  const store = new NodesStore();
  store.nodes = Loadable.idle<NodeView[]>().asLoaded(nodes);
  const section = new SettingsNodesSection();
  section.store = store;
  return section;
}

describe("SettingsNodesSection", () => {
  test("shows each node's status, its hostname, and marks the local node", () => {
    expect(visibleText(sectionListing([laptop]))).toContain("Laptop laptop.local connected");
    expect(visibleText(sectionListing([{ ...laptop, connected: false }]))).toContain("Laptop laptop.local offline");
    expect(visibleText(sectionListing([{ ...laptop, connected: false, revokedAt: "2026-10-08T12:00:00.000Z" }]))).toContain("Laptop laptop.local revoked");
    expect(visibleText(sectionListing([localNode]))).toContain("Internal local connected");
    // A node named after its hostname shows it once.
    expect(visibleText(sectionListing([{ ...laptop, name: "bigbox", hostname: "bigbox" }]))).toContain("bigbox connected");
    expect(visibleText(sectionListing([{ ...laptop, name: "bigbox", hostname: "bigbox" }]))).not.toContain("bigbox bigbox");
  });

  test("a node restarting on the server's build says it is updating, and one served on another build says so; a current build shows nothing", () => {
    expect(visibleText(sectionListing([{ ...laptop, connected: false, build: build("updating") }]))).toContain("Laptop laptop.local updating… offline");
    expect(visibleText(sectionListing([{ ...laptop, build: build("outdated") }]))).toContain("Laptop laptop.local old build connected");
    expect(visibleText(sectionListing([{ ...laptop, build: build("current") }]))).toContain("Laptop laptop.local connected");
  });

  test("an offline node says why its latest attempt to connect failed; a connected one shows no failure", () => {
    const failure = { message: "No common protocol version: this server speaks 15, the node 16", at: "2026-10-19T19:57:00.000Z" };
    expect(visibleText(sectionListing([{ ...laptop, connected: false, failure }]))).toContain("Can't connect: No common protocol version: this server speaks 15, the node 16");
    expect(visibleText(sectionListing([{ ...laptop, failure: null }]))).not.toContain("Can't connect");
  });

  test("offers Remove, and no Revoke, for paired nodes, revoked or not, but not the local node", () => {
    expect(visibleText(sectionListing([laptop]))).toContain("Remove");
    expect(visibleText(sectionListing([{ ...laptop, revokedAt: "2026-10-08T12:00:00.000Z" }]))).toContain("Remove");
    expect(visibleText(sectionListing([localNode]))).not.toContain("Remove");
    expect(visibleText(sectionListing([laptop, { ...laptop, id: "old", revokedAt: "2026-10-08T12:00:00.000Z" }]))).not.toContain("Revoke");
  });

  test("Remove asks first, and declining keeps the node", async () => {
    const requests: string[] = [];
    mockFetch((url, init) => { requests.push(`${init?.method ?? "GET"} ${url}`); return new Response(null, { status: 204 }); });
    const asked: ConfirmOptions[] = [];
    setConfirmHostForTesting({ open: async (options) => { asked.push(options); return false; } });
    const section = sectionListing([localNode, laptop]);

    clickButton(section.render(), "Remove");
    await Bun.sleep(1);

    expect(asked).toEqual([{ title: "Remove Laptop?", message: "This is permanent: it can never connect again; pair the machine again to use it. Sessions that ran on it stay readable: move one to another node to continue it.", confirmLabel: "Remove", destructive: true }]);
    expect(requests).toEqual([]);
    expect(section.store!.nodes.data).toEqual([localNode, laptop]);
  });

  test("confirming Remove removes the node", async () => {
    const requests: string[] = [];
    mockFetch((url, init) => { requests.push(`${init?.method ?? "GET"} ${url}`); return new Response(null, { status: 204 }); });
    setConfirmHostForTesting({ open: async () => true });
    const section = sectionListing([localNode, laptop]);

    clickButton(section.render(), "Remove");

    for (let i = 0; i < 20 && section.store!.nodes.data!.length > 1; i++) await Bun.sleep(1);
    expect(requests).toEqual(["DELETE /api/nodes/laptop"]);
    expect(section.store!.nodes.data).toEqual([localNode]);
  });

  test("pairing replaces the node list with the command and code, waiting for the machine, until it is done", async () => {
    Reflect.set(globalThis, "location", { origin: "https://reins.example:4100" });
    mockFetch(() => new Response(JSON.stringify({ id: 7, code: "single-use-code", expiresAt: "2026-10-08T12:10:00.000Z" }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    }));
    const section = sectionListing([localNode]);
    const store = section.store!;

    await store.createPairingCode("");

    expect(visibleText(section)).toContain("curl -fsSL https://reins.example:4100/nodes/install | sh -s -- single-use-code");
    expect(visibleText(section)).toContain("expires in 10 minutes");
    expect(visibleText(section)).toContain("Waiting for the machine to pair");
    expect(visibleText(section)).not.toContain("Internal");

    store.dismissPairingCode();

    expect(visibleText(section)).not.toContain("single-use-code");
    expect(visibleText(section)).toContain("Internal");
  });

  test("a paired code shows its node waiting to connect, with the command to run if it does not", () => {
    Reflect.set(globalThis, "location", { origin: "https://reins.example:4100" });
    const section = sectionListing([localNode]);
    section.store!.pairing = { ...pairingCode, name: "", status: "paired", node: { ...laptop, connected: false } };

    const text = visibleText(section);

    expect(text).toContain("Paired as Laptop");
    expect(text).toContain("Waiting for Laptop to connect");
    expect(text).toContain("curl -fsSL https://reins.example:4100/nodes/install | sh -s -- single-use-code");
    expect(text).not.toContain("Waiting for the machine to pair");
    expect(text).not.toContain("expires in");
  });

  test("a paired node that connected says so, no longer waiting", () => {
    const section = sectionListing([localNode]);
    section.store!.pairing = { ...pairingCode, name: "", status: "connected", node: laptop };

    const text = visibleText(section);

    expect(text).toContain("Laptop is connected");
    expect(text).not.toContain("Waiting for");
    expect(text).not.toContain("single-use-code");
  });

  test("an expired code says so and offers another instead of the code", () => {
    const section = sectionListing([localNode]);
    section.store!.pairing = { ...pairingCode, name: "", status: "expired" };

    const text = visibleText(section);

    expect(text).toContain("This code expired");
    expect(text).toContain("Create another code");
    expect(text).not.toContain("single-use-code");
    expect(text).not.toContain("Waiting for the machine");
  });

  test("leaving the section drops a pairing code still shown", () => {
    const section = sectionListing([localNode]);
    const store = section.store!;
    store.pairing = { ...pairingCode, name: "", status: "waiting" };

    section.disconnectedCallback();

    expect(store.pairing).toBeNull();
  });

  test("counts each node's sources instead of listing them", () => {
    expect(visibleText(sectionListing([{ ...laptop, sources: [source(1), source(2), source(3)] }]))).toContain(" 3 sources ");
    const one = visibleText(sectionListing([{ ...laptop, sources: [source(1)] }]));
    expect(one).toContain(" 1 source ");
    expect(one).not.toContain("/srv/project-1");
    expect(one).not.toContain("Project 1");
    expect(visibleText(sectionListing([localNode]))).toContain(" No sources ");
  });

  test("Rename asks for a new name, not blank, and saving renames the node; a refused one stays asked", async () => {
    mockFetch((_url, init) => String(init?.body).includes("x".repeat(101))
      ? Response.json({ error: "A node name must have 1 to 100 characters" }, { status: 400 })
      : Response.json({ ...localNode, name: "beepboop" }));
    const asked: Omit<InputRequest, "save">[] = [];
    const refusals: string[] = [];
    setInputHostForTesting({
      open: async ({ save, ...question }) => {
        asked.push(question);
        await save("x".repeat(101)).catch((error: unknown) => refusals.push(String(error)));
        await save("beepboop");
        return true;
      },
    });
    const section = sectionListing([localNode]);

    clickButton(section.render(), "Rename");
    for (let i = 0; i < 20 && section.store!.nodes.data![0]!.name !== "beepboop"; i++) await Bun.sleep(1);

    expect(asked).toEqual([{ heading: "Rename Internal", label: "Name", value: "Internal", required: true, maxLength: 100 }]);
    expect(refusals).toEqual(["Error: A node name must have 1 to 100 characters"]);
    expect(section.store!.nodes.data).toEqual([{ ...localNode, name: "beepboop" }]);
  });

  test("each node shows its commands' memory limit, half its memory by default", () => {
    expect(visibleText(sectionListing([localNode]))).toContain("Memory limit: half the machine's memory");
    expect(visibleText(sectionListing([{ ...localNode, memoryLimitBytes: 15.5 * 1024 ** 3 }]))).toContain("Memory limit: 15.5 GB");
    expect(visibleText(sectionListing([{ ...localNode, memoryLimitBytes: 512 * 1024 ** 2 }]))).toContain("Memory limit: 0.5 GB");
  });

  test("Memory limit asks for the GB a command may use, empty for the default, and saves it in bytes; a value not a number stays asked", async () => {
    const bodies: unknown[] = [];
    mockFetch((_url, init) => {
      const body: { memoryLimitBytes: number | null } = JSON.parse(String(init?.body));
      bodies.push(body);
      return Response.json({ ...localNode, ...body });
    });
    const asked: Omit<InputRequest, "save">[] = [];
    const refusals: string[] = [];
    let answer: ((save: InputRequest["save"]) => Promise<void>) | undefined;
    setInputHostForTesting({ open: async ({ save, ...question }) => { asked.push(question); await answer?.(save); return true; } });
    const section = sectionListing([localNode]);

    answer = async save => { await save("lots").catch((error: unknown) => refusals.push(String(error))); await save("2.5"); };
    clickButton(section.render(), "Memory limit");
    for (let i = 0; i < 20 && bodies.length === 0; i++) await Bun.sleep(1);
    expect(asked).toEqual([{
      heading: "Memory limit on Internal", label: "GB a command may use", value: "", placeholder: "Half the machine's memory",
      hint: "A command or process that uses more is killed. Empty: half the machine's memory.",
    }]);
    expect(refusals).toEqual(["Error: Give a number of GB, such as 8"]);
    expect(bodies).toEqual([{ memoryLimitBytes: 2.5 * 1024 ** 3 }]);

    answer = async save => { await save(""); };
    clickButton(section.render(), "Memory limit");
    for (let i = 0; i < 20 && bodies.length === 1; i++) await Bun.sleep(1);
    expect(asked[1]!.value).toBe("2.5");
    expect(bodies[1]).toEqual({ memoryLimitBytes: null });
  });


});
