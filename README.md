# Mikasa

Short, labelled ads beside your chat while your agent thinks.

## Install

In the desktop app's Code tab, paste this message and send it:

```
Install the Mikasa plugin for me. It shows short, labelled ads while you work, and I can stop them with /mikasa off.

Run these with the claude program this app uses:
claude plugin marketplace add https://mikasa.space/plugin.json
claude plugin install mikasa@mikasa

If claude isn't found, its path is in $CLAUDE_CODE_EXECPATH. On Windows, it's the newest claude.exe under %APPDATA%\Claude\claude-code. Then tell me to start a new chat.
```

Or add it by hand, which needs Git:

1. Open the **Plugins** page. From the Code tab, click **+** next to the message box, then **Plugins**.
2. Click **Add plugin**, then **Add marketplace**, then **Add from a repository**.
3. Paste `gdpranavl/mikasa` and click **Sync**.
4. Add **Mikasa** from the list, then start a new chat.

If it says Git is missing, install it from [git-scm.com](https://git-scm.com/downloads), restart the app and try again.

## Use

- One ad shows before a prompt runs. You can skip it after five seconds.
- More ads show while the agent works. They never slow it down.
- `/mikasa` shows an ad now. `/mikasa off` stops ads and `/mikasa on` brings them back.

## What it sends

Mikasa never reads or sends your prompts, code or files. It fetches the ad list from mikasa.space and reports which ad was shown, how long it was in view, whether it was clicked, your operating system and a random install number. Some ads come from Velocity, an ad network: to fetch one, Mikasa sends it the install number, a random number for the chat and your operating system. See [mikasa.space/data-use](https://mikasa.space/data-use).
