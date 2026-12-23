# EV design system

EV looks like a companion on a stage: the 3D avatar carries the state and the interface stays quiet around it.

The values live in [`apps/desktop/src/styles/tokens.css`](../apps/desktop/src/styles/tokens.css), in three layers.

| Layer | Example | Rule |
|---|---|---|
| Primitive | `--cyan-300` | Raw value. Never used by a component. |
| Semantic | `--color-accent` | Purpose. The only layer that changes between dark and light. |
| Component | `--button-primary-bg` | One decision for one component. |

`tests/unit/designTokens.test.ts` fails when a text colour drops below 4.5:1, a control border below 3:1, a stylesheet uses a loose colour, or a token does not exist.

## Component states

| Component | Default | Hover | Pressed | Focus | Disabled |
|---|---|---|---|---|---|
| Button | `--button-bg` | `--button-bg-hover` | opacity 0.85 | `--ring` | `disabled`, opacity 0.5, reason in text |
| Primary button | `--button-primary-bg` | `--button-primary-bg-hover` | `--button-primary-bg-active` | `--ring` | same |
| Danger button | `--button-danger-bg` | `--button-danger-bg-hover` | opacity 0.85 | `--ring` | same |
| Input | `--input-border` | `--color-text` border | n/a | `--ring` | reason shown as placeholder and text |
| Tab | `--tab-fg` | `--color-text` | n/a | `--ring` | n/a |

Priority when several apply: disabled, loading, pressed, focus, hover.

## Rules

- An assistant state is always shown with a word or an icon as well as its `--state-*` colour.
- Motion uses the time tokens and animates only `transform` and `opacity`. Exits are shorter than entries.
- With reduced motion, panels appear without movement and the state is still visible.
- Icons are inline SVG with one stroke width (`--icon-stroke`). No emoji.
