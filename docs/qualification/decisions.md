# Decisions

The log of human decisions in the PRO qualification. Append one entry per decision, newest last: the date (Asia/Tbilisi), the question as it was put, the answer verbatim, what it permits, and when it is used up. Do not edit earlier entries; record a correction as a new entry.

Decisions before 4 December 2026 are recorded verbatim in [the archived AGENTS.md](../archive/2026-11-29-AGENTS.md) and in the closed operator workplan `docs/evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/module-workplan.md`. The entries below summarise those still relevant.

## Standing

| Date   | Answer (verbatim where quoted)                                                                                                                      | Permits                                                                                                                 | Status                       |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| 26 Oct | summary: approval of `docs/PQE-PRO-Implementation-Plan.md`; verbatim text in the archive                                                            | the complete PRO programme and its named qualification stages                                                           | in force                     |
| 12 Nov | "Разрешаю один новый M5-набор rc12 и точечный допуск Colima по плану версии 2. Продолжай PRO без повторных вопросов в рамках согласованного плана." | the single set `candidate-20261112-m5-rc12`, its three profiles, its native legacy target and the Colima reference host | in force                     |
| 13 Nov | summary: clock-owner repair within the failed-scenario repair scope; no separate human sentence                                                     | keep `CAP_SYS_TIME` removed from the VM guest agent, NTP retained                                                       | in force (machine state)     |
| 28 Nov | "Нужно продолжить работу и довести до конца чтобы было 10/10"                                                                                       | resuming the PRO goal                                                                                                   | suspended by the 29 Nov stop |
| 28 Nov | "сделал" (to the quiet-host request)                                                                                                                | the measurement host condition for every performance and soak interval ([host.md](host.md))                             | in force                     |

## Log

### 29 November 2026 — stop

- Answer: "Остановись короче, мы делаем оптимизацию в другом чате".
- Effect: the third complete start (run `ee5befeb`) was stopped after stage 50. Earlier "repair and continue" permissions ended. PRO goal work paused.

### 29 November 2026 — documentation overhaul

- Request: "Хорошо давай так, полностью перепишем Аgents.md. Используем бест практис инструкции на этот счет. если где то нужны скиллы используем их. docs/ поместим все нужны инструкции и описания, docs/domains тут опишем домены. Удалим все лишнее учитывая наши пред. ошибки."
- After the operator reported that a qualification was running: "Остановил прогон. ДЕЛАЙ ВСЕ так, чтобы было PRO!"
- Permits: rewriting `AGENTS.md` and the documentation, with sub-agents, accepting that the edits to frozen source members void the freeze v7 receipts.
- Does not permit: commits, a successor freeze, a review, or any qualification run.

### 5 December 2026 — commit the documentation and prepare v8

- Question: commit the documentation overhaul, and put four improvements into the successor freeze v8 (take `AGENTS.md` and the status documents out of the frozen source; keep the launcher in `scripts/qualification/`; add a no-load preflight to `verify-pro`; remove change-time from the remaining file-identity guards)?
- Answer: "Да на оба, коммить и готовь v8".
- Permits: one local commit of the documentation on a branch; implementing those four improvements, the v8 receipt paths, and their static checks and affected fast tests.
- Does not permit: a push, the freeze itself, a review, any stage run or a complete start. Those come as one question once v8 is ready.
