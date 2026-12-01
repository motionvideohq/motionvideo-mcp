# MotionVideo

Search the [motionvideo.xyz](https://motionvideo.xyz) catalog of AI-made motion videos, pull the original prompts behind them, and browse the motion tools and studios around them — then adapt the prompts into your own motion design work.

Bundled here: the MotionVideo MCP server (`search-videos`, `get-video`, `search-directory`, `list-filters`, plus the video gallery and detail views) and the `motionvideo` skill that teaches the search → pull prompt → adapt → credit workflow. Sign in with a free motionvideo.xyz account and `list-boards`, `get-board`, `create-board` and `add-to-board` read your boards of saved references and save the ones you like while planning. With [MotionVideo Pro or Business](https://motionvideo.xyz/pro) on that account, `search-moves` and `get-move-prompt` add copy-ready prompts from the Moves library; with Launch Videos on the plan, `search-launch-scenes`, `get-launch-prompt` and `compose-launch-prompt` turn real launch films into renderer prompts; `list-motion-kits` and `get-motion-kit` read your Motion Kit (brand, motion taste and rules) before the agent plans a release video, and `brief-motion-video` turns the kit plus your release notes into a timed beat sheet.

## Use it

- "Find motion video references for a kinetic typography intro."
- "Pull the original prompt behind twoclipping-5cba86 and adapt it for my brand."
- "Which motion studios can I hire for a product launch video?"

In Claude Code, install it in one step (2.1.275 or later):

```
/plugin install motionvideo --marketplace motionvideohq/motionvideo-mcp
```

## Data

Only `create-board` and `add-to-board` write to the site: they create a board, or add an item (or update its note) on your own boards; no tool deletes anything, and every other tool is read-only. Public catalog queries and requested slugs pass through `https://mcp.motionvideo.xyz/mcp` to motionvideo.xyz's query endpoints; the list of filter values is cached in memory for ten minutes. The four catalog tools need no account. Catalog resources, the `remix-video` prompt, and the account and board tools require OAuth sign-in with a free motionvideo.xyz account; Pro tools additionally require a Pro or Business plan, including a Business seat. Use an OAuth-capable client and leave authorization discovery enabled rather than forcing “No Auth.” Account/Pro tools forward the verified bearer token to motionvideo.xyz; the site checks the plan for Pro tools, and successful moves lists are cached per account for ten minutes. The bundled skill stores no data; the host client manages OAuth credentials. Results link to motionvideo.xyz pages and credit the original creators.

Release 1.2.0 adds the board tools (`list-boards`, `get-board`, `create-board`, `add-to-board`), the Launch Videos tools (`search-launch-scenes`, `get-launch-prompt`, `compose-launch-prompt`) and the Motion Kit tools (`list-motion-kits`, `get-motion-kit`, `brief-motion-video`). Building this bundle does not deploy the remote server.

## License

MIT. The MotionVideo brand and catalog content belong to motionvideo.xyz.
