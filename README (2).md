# MINEGENESIS
An AI Minecraft Java bot with console chat, in-game chat, survival and memory.

## Setup
1. Install Node.js 22+.
2. Copy `settings.example.json` to `settings.json` and fill it in.
3. Put your own Minecraft name in `chat.owners`.
4. For free local AI, install Ollama and run `ollama pull llama3.2`.
5. Run `npm install`, then `npm start`.

For an OpenAI-compatible service, set `ai.provider` to `openai`, set `ai.url` and `ai.model`, and set the `AI_API_KEY` environment variable.

## Talking to it
- Console: type a command (`help`) or just chat. `say hi` speaks in game.
- In game: mention its name, whisper it, or start with `!` (for example `!follow`).
- Only owners can give orders. Others can chat and ask `!status`.

On offline-mode servers anyone can fake a name, so require a login plugin before trusting owners.

## Character and travel
- He talks as someone born in this world, types with a delay and looks at people. He still says he is an AI when sincerely asked.
- `join host:port [version]` in the console moves him to another Java server. For online-mode servers set `bot-account.type` to `microsoft` and use your account email as `username`.
- The login password is only sent to the server in `settings.json`.

## Learning
- Sets its own goals and scores which ones work in each situation (`auto on|off`, `stats`).
- `learn <task>` plans, tries, retries, and saves the steps that worked (`skills`).
- Tries different fighting tactics and favours the better ones.
- `design <name> <idea>` then `build <name>` for original structures. `build shelter` needs no AI.
- Experience is saved in `brain.json`.

## Progression and memory
`progress`, `get <item>`, `smelt`, `farm`, `store`, `hunt`, `mark`/`go`, `evolve`/`rollback`. Armor and shields are equipped automatically.

`farm` handles wheat, carrots, potatoes and beetroot. `breed <animal>` feeds a pair. `build` gathers wood or dirt first.

## Spec coverage
| Spec area | Status |
|---|---|
| Survival, gathering, crafting, progression to diamond | Basic |
| Memory, goals, learning from failure, generations | Basic |
| Combat, PvP, building, chat | Basic |
| Villagers, enchanting, brewing, portals, voice output | Basic, untested |
| Nether and End progression, redstone | Not built |
| Voice input, vision, neural network training, multiple agents | Not built |

## More commands
`trades`, `trade <number>`, `enchant <item>`, `brew <ingredient>`, `portal`. Set `ai.voice` to `true` to hear console replies (Linux needs `espeak`).

## Server rules
Only run this where bots are allowed. `hunt` and `store` use whatever animals or chest are nearby, so use them only on your own.
