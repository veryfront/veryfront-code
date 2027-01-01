import type { CommandHelp } from "../../help/types.ts";

export const knowledgeHelp: CommandHelp = {
  name: "knowledge",
  category: "files",
  description: "Ingest documents or export project knowledge as an OKF archive",
  usage:
    "veryfront knowledge ingest <source...> [options]\n         veryfront knowledge export --output <file> [options]",
  options: [
    {
      flag: "--output, -o <file>",
      description: "Required for export. Replace the file only after the download completes.",
    },
    {
      flag: "--output-dir <directory>",
      description: "Write generated knowledge files to a local directory",
    },
    {
      flag: "--project, -p <slug>",
      description: "Project slug override (otherwise inferred from env/config)",
    },
    {
      flag: "--path <prefix>",
      description: "Upload prefix or local directory used with --all",
    },
    {
      flag: "--all",
      description: "Ingest all files under the given --path prefix or directory",
    },
    {
      flag: "--recursive",
      description: "Recurse into subdirectories for local directory ingestion",
    },
    {
      flag: "--branch, -b <name-or-id>",
      description: "Write generated knowledge files to an existing project branch",
    },
    {
      flag: "--okf-bundle",
      description:
        "Preserve OKF bundle bytes and paths. Reject OKF and Veryfront errors. Allow warnings.",
    },
    {
      flag: "--no-upload-original",
      description:
        "Keep local originals out of project uploads (default: upload them and record uploads/... as the resource)",
    },
    {
      flag: "--json, -j",
      description: "Output machine-readable JSON",
    },
  ],
  examples: [
    "veryfront knowledge export --output knowledge.tar",
    "veryfront knowledge ingest uploads/contracts/q1.pdf --json",
    "veryfront knowledge ingest uploads/contracts/a.pdf uploads/contracts/b.pdf uploads/contracts/c.pdf --json",
    "veryfront knowledge ingest /workspace/uploads/q1.pdf --json",
    "veryfront knowledge ingest --path uploads/ --all --json",
    "veryfront knowledge ingest --path uploads/ga4 --all --okf-bundle --branch feature/docs --json",
  ],
  notes: [
    "Export downloads readable knowledge from main as an OKF tar archive. An interruption discards partial output. With --json, status goes to stdout.",
    "Export limits are 10,000 files, 8 MiB per file and 1 GiB of source text.",
    "Other programs must not change the output directory during ingestion; compatible CLI writers coordinate through reservations. Start a new run after external changes.",
    "Unverifiable output reservations stay busy. Stop all writers before inspecting or manually recovering reservation metadata; reservations do not expire by age.",
    "Primary subcommand: ingest",
    "`uploads/...` means a remote project upload; use `./uploads/...` or `/workspace/uploads/...` to force a local file",
    "`ingest` orchestrates upload resolution, parsing, and project file writes",
    "PDF, Office, EPUB, HTML, and RTF sources are parsed by the Kreuzberg document extension. The standalone binary includes it; with the veryfront npm package, also install @veryfront/ext-document-kreuzberg at the same version",
    "Plain text, Markdown, JSON, CSV, TSV, and common code files are converted directly by the CLI",
  ],
};
