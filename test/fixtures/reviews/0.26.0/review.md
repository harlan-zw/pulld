<!-- pulld:overview:pr-585 -->
<!-- pulld:reviewed-sha:d1539ac01fbeac62a6d6654984cd908f082b3220 -->
<!-- pulld:reviewed-base-sha:9974907db227bcd3426a46314d0474092959b770 -->
<!-- pulld:reviewed-base:main -->
⚪ **Review** · needs human review · 2 follow-ups · V75

No blocking issues found in [`d1539ac`](https://github.com/harlan-zw/unlighthouse/commit/d1539ac01fbeac62a6d6654984cd908f082b3220).

Needs human review: This workflow requires a maintainer to review the change.

<details><summary><b>2 follow-ups</b> · none block merge</summary>

**In this change.**

- `medium · 92%` Allowed startUrl redirect can exceed maxRoutes · [`html.ts:394`](https://github.com/harlan-zw/unlighthouse/blob/d1539ac01fbeac62a6d6654984cd908f082b3220/packages/core/src/crawlers/html.ts#L394)
  Fix: Skip and return when discovered.size >= limit for an unseen redirect target, and call closeIterator() if adding it reaches limit.
  - [ ] Fix <!-- pulld:action:fix:6fa915921eca2f586ed64cebc17f1d84d56e6ae530dfbdfb12d682f46dfb5588 -->
  - [ ] File issue <!-- pulld:action:file-issue:6fa915921eca2f586ed64cebc17f1d84d56e6ae530dfbdfb12d682f46dfb5588 -->
  - [ ] Dismiss <!-- pulld:action:dismiss:6fa915921eca2f586ed64cebc17f1d84d56e6ae530dfbdfb12d682f46dfb5588 -->

**Already in `main`.**

- `medium · 93%` htmlCrawler invokes audit and completion events for excluded startUrl · [`html.ts:438`](https://github.com/harlan-zw/unlighthouse/blob/d1539ac01fbeac62a6d6654984cd908f082b3220/packages/core/src/crawlers/html.ts#L438)
  Fix: After link extraction, when input === startKey and runOpts.allows rejects url, emit url-skipped with reason excluded and pass duplicate=true to runAuditAndDelay so runOpts.audit is not called.
  - [ ] Fix <!-- pulld:action:fix:7c789ed826b8be9455d72c649b3d809e6fb2a9e6a57544ce9cc835af042f4dfa -->
  - [ ] File issue <!-- pulld:action:file-issue:7c789ed826b8be9455d72c649b3d809e6fb2a9e6a57544ce9cc835af042f4dfa -->
  - [ ] Dismiss <!-- pulld:action:dismiss:7c789ed826b8be9455d72c649b3d809e6fb2a9e6a57544ce9cc835af042f4dfa -->

</details>

<details><summary>Score breakdown</summary>

- **Value:** `V75` (solid · impact 79 · craft 71 · proof 74 · vision Aligned · scope Focused)
- **Risk floor:** `Contained` · ease 5/5
- **Config:** preset `strict` · `agy`
- **Logs:** [View CI run](https://github.com/harlan-zw/unlighthouse/actions/runs/50959933792)

</details>

<details><summary>Review context</summary>

- `Workspace snapshot · base 9974907d · head d1539ac0`
- `Changed files (4) · packages/contracts/src/ports/crawler.ts, packages/core/src/core.ts, packages/core/src/crawlers/html.ts, packages/core/test/html-crawler-stream.test.ts`
- `Rule files · GLOSSARY.md, COPY.md, VISION.md`
- `Policy files · .pulld.yaml`
- `Snapshot entries omitted · 31`

</details>

<a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="18" height="18" alt="" align="absmiddle"> <strong>Pulldemon</strong></a> <sub>·</sub> <sub>Automated review · `agy` · [run logs](https://github.com/harlan-zw/unlighthouse/actions/runs/50959933792) · [AI policy](https://harlanzw.com/blog/ai-in-open-source) · `@pulld review` · `@pulld repair` · a person merges</sub>
