# Coding Agent

An AI assistant that can read, understand, and modify project files.

## What's included

- Coder agent with file system tools
- Read, list, and edit files through conversation
- Safe search/replace editing pattern

## Structure

```
agents/coder.ts        Agent with coding instructions
tools/
  read-file.ts         Read file contents
  list-files.ts        List directory contents
  edit-file.ts         Search and replace in files
lib/
  project-files.ts     Project file access, local or on Veryfront Cloud
app/
  api/ag-ui/route.ts    AG-UI endpoint
  page.tsx             Chat interface
```

## Where the tools read files

With `veryfront dev`, the tools read and edit the project folder on your machine.

On Veryfront Cloud, the runtime does not run from the project folder. The tools
read and edit the project's files through the platform file operations
(`veryfront__list_files`, `veryfront__get_file`, and `veryfront__update_file`),
which each tool declares in `delegatedPlatformTools`. An agent run on Veryfront
Cloud grants them, and reads and saves the run's preview branch, else `main`.
When a run does not grant them, for example in a task, the tools use the folder
they run from, and answer that the runtime has no local copy of the project
files when that folder is not the project.

This starter is not production-ready.

## Edit confirmation

The agent asks before each edit and shows the file and proposed replacement in
the approval card. With `veryfront dev`, approve or deny the edit in your local
chat. In a deployed project, a different account owner or admin must approve.
If you work alone, you cannot approve your own deployed edits. A denied edit or
a runtime without an approval channel leaves the file unchanged.
