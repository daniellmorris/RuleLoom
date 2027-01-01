# Connect Codex or Claude Code

Open **Runners → Connect an AI assistant** for the setup guide. You need Python
3.10 or later and a RuleLoom admin account.

For Codex, install the plugin from the RuleLoom marketplace.

```sh
codex plugin marketplace add daniellmorris/RuleLoom --sparse .agents/plugins
codex plugin add ruleloom@ruleloom-plugins
```

For Claude Code, use these commands.

```sh
claude plugin marketplace add daniellmorris/RuleLoom
claude plugin install ruleloom@ruleloom-plugins
```

Start a new session. In Codex, ask to use **$ruleloom-connect**. In Claude
Code, run `/ruleloom:ruleloom-connect`. Follow the skill’s instructions to
run the connection helper in your terminal, where it prompts for your
orchestrator URL and admin credentials. The helper verifies the server and
stores the expiring session locally.

Ask the assistant to validate runner YAML before uploading it. Address any
reported issues and run validation again before deploying.
