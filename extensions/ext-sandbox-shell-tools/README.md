# @veryfront/ext-sandbox-shell-tools

> **Category:** Sandbox | **Contract:** `SandboxShellToolsProvider` |
> **Built-in**

Provides the `SandboxShellToolsProvider` contract using AI SDK tools and Zod schemas.

Core Veryfront code depends on the sandbox shell tools contract only. This
extension creates command, read-file, and write-file tools for the supplied sandbox.
Command output retains the 30,000-character limit for each output stream.
When the tool shortens a stream, it sets `stdoutTruncated` or `stderrTruncated`
to `true`. The marker counts only the characters removed by the tool. For an
unchanged stream, the tool preserves the sandbox flag if supplied. A missing
flag means completeness is unknown.

## Supply-chain boundary

This extension is a sensitive sandbox execution boundary. Keep AI SDK and Zod
in this extension instead of importing them from core, CLI, React, or unrelated
extensions.

Commands and file operations delegate to the supplied Sandbox contract. This
extension does not run an embedded shell interpreter. Audit the selected sandbox
implementation separately when qualifying shell execution.

## Capabilities

- **sandbox `bash`:** Creates shell tools that execute commands through the
  configured sandbox provider. The extension does not spawn local processes
  directly, but it exposes command execution inside the sandbox boundary.
