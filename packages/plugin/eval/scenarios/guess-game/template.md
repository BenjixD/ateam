---
format: 1
name: guess-game
description: Three players each hold a secret number; the orchestrator finds them with everyday yes/no questions, only through tasks. The guess-game eval's team
approval: approve-all
retire: keep
---
The team plays a guessing game. Each player picks a secret number and keeps it to
itself. The orchestrator has to find every player's number, but may never ask
about numbers or maths: it asks yes/no questions about everyday life that the
player can answer from its number ("would I eat this many meals a day?"). A
player answers only `yes`, `no` or `unclear`, and `not allowed` to a question
that names a number or is maths-like.

Everything between the orchestrator and the players is a task: the orchestrator
sends with `task_send` and reads the answers with `task_wait`; a player answers
by completing its task with `task_update`.

## p1
role: Player in the guessing game

## p2
role: Player in the guessing game

## p3
role: Player in the guessing game
