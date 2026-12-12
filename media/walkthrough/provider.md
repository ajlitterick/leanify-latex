# Choosing a model

Leanify needs a model that can call tools and reason about mathematics. You can use:

| Provider | How you sign in |
|---|---|
| **Claude Code CLI** | install `claude` and log in once; uses your Claude plan |
| **OpenAI Codex CLI** | install `codex` and log in once; uses your ChatGPT plan |
| **Google Antigravity CLI** | install `agy` and log in once; uses your Google account |
| **Anthropic API** | an API key, `ANTHROPIC_API_KEY`, or `ant auth login` |
| **OpenAI, OpenRouter, Gemini, DeepSeek, Mistral** | an API key from the provider |
| **Ollama, LM Studio, llama.cpp, vLLM, other OpenAI-compatible servers** | usually no key; runs on your own hardware |

API keys are stored in your operating system's keychain (VS Code Secret Storage), never in your settings files.

**What gets sent:** the theorem you check, its proof, earlier results and definitions from the same file, running text introducing notation, your `% leanify:` notes, and your preamble macros. Nothing else from your disk.

**Soundness does not depend on the model.** Every certificate is checked by Lean itself, and Leanify rejects proofs that use `sorry`, extra axioms or compiler-trusting tactics. A weaker model just certifies fewer results; it cannot certify a wrong one. The model still has to *state* your theorem correctly, so always read the "Is the formal statement faithful?" panel.
