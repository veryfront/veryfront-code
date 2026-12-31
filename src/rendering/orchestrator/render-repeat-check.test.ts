import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { mayRepeatEffects } from "./render-repeat-check.ts";

const check = (...sources: string[]) =>
  mayRepeatEffects(new Map(sources.map((source, index) => [`/project/${index}.tsx`, source])));

const READS: Record<string, string[]> = {
  "a page that only renders": ["export default function Page() { return <p>hi</p>; }"],
  "a read in an async component": [
    `export default async function Page() { const r = await fetch("https://example.com/a", { headers: {} }); return <p>{r.status}</p>; }`,
  ],
  "a named GET": [
    `export default async function Page() { await fetch("https://example.com", { method: "GET" }); return null; }`,
  ],
  "a write in an event handler": [
    `export default function Page() { return <button onClick={() => fetch("/api", { method: "POST" })}>go</button>; }`,
  ],
  "a write in a handler with a name": [
    `export default function Page() { const save = async () => { await fetch("/api", { method: "POST" }); }; return <form onSubmit={save} />; }`,
  ],
  "a write in an effect": [
    `import { useEffect } from "react";
export default function Page() { useEffect(() => { fetch("/api", { method: "POST" }); }, []); return null; }`,
  ],
  "a write in a data function": [
    `import pg from "pg";
export async function getServerData() { await pg.query("x"); await fetch("/api", { method: "POST" }); return { props: {} }; }
export default function Page() { return null; }`,
  ],
  "a package in a component that is not async": [
    `import { format } from "date-fns"; export default function Page() { return <p>{format(0)}</p>; }`,
  ],
  "a package's component in an async component": [
    `import { Dialog } from "ui"; export default async function Page() { return <Dialog />; }`,
  ],
};

const CHANGES: Record<string, string[]> = {
  "a write in an async component": [
    `export default async function Page() { await fetch("/api", { method: "POST" }); return null; }`,
  ],
  "options that cannot be read": [
    `export default async function Page({ options }) { await fetch("/api", options); return null; }`,
  ],
  "options with a spread": [
    `export default async function Page({ options }) { await fetch("/api", { ...options }); return null; }`,
  ],
  "a method that is not a constant": [
    `export default async function Page({ method }) { await fetch("/api", { method }); return null; }`,
  ],
  "a write through a helper in another file": [
    `import { save } from "./1.tsx"; export default async function Page() { await save(); return null; }`,
    `export const save = async () => { await send(); };
function send() { return globalThis.fetch("/api", { method: "PUT" }); }`,
  ],
  "a write when the file loads": [
    `fetch("/api", { method: "POST" }); export default function Page() { return null; }`,
  ],
  "a write as a request object": [
    `export default async function Page() { await fetch(new Request("/api", { method: "POST" })); return null; }`,
  ],
  "a request under another name": [
    `const send = globalThis.fetch; export default async function Page() { await send("/api", { method: "POST" }); return null; }`,
    `const post = fetch; export default async function Other() { await post("/api", { method: "POST" }); return null; }`,
  ],
  "a write that an attribute calls": [
    `const send = () => fetch("/api", { method: "POST" }); export default function Page() { return <p onClick={send()} />; }`,
  ],
  "a write in a wrapped component": [
    `import { memo } from "react"; const Page = memo(() => { fetch("/api", { method: "DELETE" }); return null; }); export default Page;`,
  ],
  "a write in a list callback": [
    `export default function Page({ items }) { return items.map((item) => { fetch("/api", { method: "POST" }); return item; }); }`,
  ],
  "a package in an async component": [
    `import { query } from "db"; export default async function Page() { return <p>{await query("x")}</p>; }`,
  ],
  "a client made from a package in another file": [
    `import { sql } from "./1.tsx"; export default async function Page() { const rows = await sql\`select 1\`; return <p>{rows}</p>; }`,
    `import { connect } from "db"; export const sql = connect("x");`,
  ],
  "a package in an unnamed async component": [
    `import db from "db"; export default async () => { await db.items.add(); return null; };`,
  ],
  "a package in an async component with a small name": [
    `import db from "db"; const page = async () => { await db.add(); return null; }; export default page;`,
  ],
};

describe("rendering/render-repeat-check", () => {
  for (const [name, sources] of Object.entries(READS)) {
    it(`accepts ${name}`, async () => assertEquals(await check(...sources), false));
  }
  for (const [name, sources] of Object.entries(CHANGES)) {
    it(`finds ${name}`, async () => assertEquals(await check(...sources), true));
  }
});
