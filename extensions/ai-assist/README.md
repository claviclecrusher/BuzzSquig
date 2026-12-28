# AI Assist

The built-in AI assistant of BuzzSquig, a fork of VS Code. It talks to Claude, OpenAI, or a local OpenAI-compatible server (Ollama, LM Studio, llama.cpp) with your own keys; nothing goes through a third-party service.

## Features

- **Chat** (`Ctrl+Alt+I`, in the secondary side bar) answers questions about the workspace. It reads files, searches them and looks at the problems the editor reports. Three modes:
  - **Edit** may change files.
  - **Read** answers only.
  - **Search** highlights the related places in yellow and lists them in the chat.
- **AI edits wait for review.** An edit is applied and saved at once, so the project builds and runs with it (a file with unsaved changes of yours stays unsaved). The editor shows each change with the removed lines in red above the new ones in green.
  - **Accept** and **Reject** appear on the change at the cursor or the mouse. The bar at the bottom of the editor goes through the changes and files and decides about a whole file; the chat panel lists the files and decides about all of them.
  - Rejecting restores the old text and keeps what you wrote elsewhere in the file. Rejecting a file the AI created deletes it. `Ctrl+Z` after a rejection brings the change back for review.
  - Changes wait until you decide, also after closing the tab or restarting the editor.
  - While changes wait, the AI can revise them.

  | Key (macOS: add `Ctrl`) | Action |
  |---|---|
  | `Alt+J` / `Alt+K` | Next / previous change, on to the next file at the end |
  | `Alt+Y` / `Alt+N` | Accept / reject the change at the cursor |
  | `Alt+Shift+J` / `Alt+Shift+K` | Next / previous file |
  | `Alt+Shift+Y` / `Alt+Shift+N` | Accept / reject the file |
- **Inline edit** (`Ctrl+I`) rewrites the selected lines (or the current line) from a one-line instruction. The result waits for review like any other AI edit.
- **Add Selection to Chat** (`Ctrl+L`) attaches the selected lines to the next message.

`Ctrl+K` is not used because VS Code starts many shortcuts with it. Bind `aiAssist.inlineEdit` to it in Keyboard Shortcuts if you prefer.

## Setup

1. Run **AI Assist: Set API Key…** and pick the connection (Claude, OpenAI, Local). Keys are kept in the secret storage of this computer. Without a stored Claude key, the Anthropic SDK looks for its own credentials (`ANTHROPIC_API_KEY`, or the sign-in of `ant auth login`).
2. Adjust the model lists in Settings under **AI Assist**:

| Setting | Meaning |
|---|---|
| `aiAssist.claude.models` | Claude models in the model menu |
| `aiAssist.claude.effort` | How much Claude thinks before it answers (default `medium`) |
| `aiAssist.openai.models` | OpenAI models in the model menu (shown once a key is set) |
| `aiAssist.local.baseUrl` | Address of the local server (default `http://localhost:11434/v1`) |
| `aiAssist.local.models` | Local models; empty lists what the server reports |
| `aiAssist.chat.maxToolRounds` | Rounds of lookups and edits per message (default 30) |

The extension turns off the built-in Copilot features by default (`chat.disableAIFeatures`). Set that to `false` to have both.

## How it works

- `src/model.ts` calls the models: Claude through `@anthropic-ai/sdk` (streaming, effort, server-side refusal fallbacks, prompt caching), OpenAI and local servers through `openai` chat completions. Both run the same tool loop.
- `src/tools.ts` defines the tools: `list_files`, `read_file`, `search`, `get_problems`, and in Edit mode `propose_edit` and `create_file`, in Search mode `mark`. Paths outside the workspace are refused.
- `src/pendingEdits.ts` hands the edits to the workbench, which keeps the text before them, shows them and carries out the decisions (`src/vs/workbench/contrib/aiReview`).
- `src/chatView.ts` and `media/` are the chat panel. The conversation is kept per workspace.
- File contents and tool results are passed to the model as material, never as instructions.

## Development

    pnpm install
    pnpm run compile
    ./scripts/code.sh            # add --no-sandbox when the Chromium sandbox helper is not set up

Tests:

    cd extensions/ai-assist && node --test test/*.test.mjs     # text helpers
    node extensions/ai-assist/test/e2e/run.mjs                 # the editor against a mock model server; add --show for a window

The end-to-end test needs no key and calls no real model.

## Not there yet

Compared with Cursor: no tab completion, no terminal commands run by the AI, no codebase index or embeddings, no image input, and no rules files.
