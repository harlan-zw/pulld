## A repository with a GitHub App

| What happened | First line of the comment | Check | Job | Label | Auto-merge | Outputs |
| --- | --- | --- | --- | --- | --- | --- |
| nothing found | 🟢 No problems found. | green | green | pulld:ready | off | completed, ready |
| a small remark | 🟢 No problems found. 1 optional note. | green | green | pulld:ready | off | completed, ready |
| a smaller problem | 🟢 No blocking problems found. 1 smaller problem. | green | green | pulld:ready | off | completed, ready |
| a problem | 🔴 Fix 1 problem before you merge. | red | red | pulld:blocked | off | completed, blocked |
| asks for changes, names no problem | 🔴 Please check that you want this change. | red | red | pulld:blocked | off | completed, blocked |
| a file that a person must read | 🟡 Please read login.ts yourself. No problems found. | green | green | pulld:needs-review | off | completed, review |
| both reviews found nothing | 🟡 Please read a.ts yourself. No problems found. | green | green | pulld:needs-review | off | completed, delicate |
| a part of the answer is missing | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| wrote text, and no list of problems | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, and text that we cannot read | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, then the run failed | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, GitHub takes no comment | 🟡 Please read this review in the logs. GitHub did not take its comment. | red | red | pulld:needs-review | off | incomplete, error |
| the security check stopped | 🟡 Please run the review again. The security check did not finish. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the security check found no free machine | 🟡 Please run the review again. The security check did not finish. | red | red | pulld:needs-review | off | incomplete, daemon_busy, try again |
| the security check found every machine paused | 🟡 Please run the review again. The security check did not finish. | red | red | pulld:needs-review | off | incomplete, deferred, try again |
| the security check met a plan limit | 🟡 Please run the review again. The security check did not finish. | grey | green | pulld:needs-review | off | incomplete, provider_capacity, try again |
| the security check wrote text, and no list | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the security check is about another change | 🟡 Please run the review again. The security check did not finish. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the change is too large | 🟡 Please read the rest yourself. No new problems found in the part reviewed. | red | red | pulld:needs-review | off | incomplete, partial_review |
| only a generated file is too large | 🟡 Please check that docs/openapi.json matches the code. No problems found in the rest. | green | green | pulld:needs-review | off | completed, review |
| the change is too large, and needs a security check | 🟡 Please read the rest yourself. No new problems found in the part reviewed. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the settings could not be read | 🟡 Please read the rest yourself. No problems found in the part reviewed. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the settings ask for a view of the risk, and there is none | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the settings ask for that view, and GitHub lists no files | 🟡 Please read the rest yourself. No problems found in the part reviewed. | red | red | pulld:needs-review | off | incomplete, partial_review |
| no machine is free | ⚪ Not reviewed yet. The machine that runs reviews here is busy. | red | red | none | off | skipped, daemon_busy, try again |
| a person paused every machine | ⚪ Not reviewed yet. Reviews are paused here. | grey | green | none | off | skipped, deferred, try again |
| every machine waits for its plan | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | grey | green | none | off | skipped, deferred, try again |
| no machine is online | ⚪ Not reviewed yet. The machine that runs reviews here is offline. | red | red | none | off | skipped, daemon_offline, try again |
| the service knows no machine | ⚪ Not reviewed yet. The machine that runs reviews here is offline. | red | red | none | off | skipped, daemon_offline, try again |
| no machine may take this one | ⚪ Not reviewed. The review could not start. | red | red | none | off | incomplete, failed |
| reviews are paused | ⚪ Not reviewed yet. Reviews are paused here. | grey | green | none | off | skipped, deferred, try again |
| the reviews of today are used up | ⚪ Not reviewed yet. The reviews for today are used up. | grey | green | none | off | skipped, deferred, try again |
| the last reviews of today are for other changes | ⚪ Not reviewed yet. The last reviews of today are kept for changes with fewer reviews. | grey | green | none | off | skipped, deferred, try again |
| the machine waits for its plan | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | grey | green | none | off | skipped, deferred, try again |
| the machine put it off | ⚪ Not reviewed yet. The machine that runs reviews here is busy. | red | red | none | off | skipped, deferred, try again |
| a plan limit | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | grey | green | none | off | incomplete, provider_capacity, try again |
| a limit that nobody confirmed | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | red | red | none | off | incomplete, provider_capacity, try again |
| a plan limit, and the settings require a review | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | red | red | none | off | incomplete, provider_capacity, try again |
| the reviewer failed | ⚪ Not reviewed. The review stopped before it finished. | red | red | none | off | incomplete, failed |
| somebody cancelled it | ⚪ Not reviewed. The review stopped before it finished. | red | red | none | off | incomplete, cancelled |
| the reviewer gave no answer | ⚪ Not reviewed. The review stopped before it finished. | red | red | none | off | incomplete, failed |
| the connection broke | ⚪ Not reviewed. The review stopped before it finished. | grey | red | none | off | incomplete, error |
| the service refused it | ⚪ Not reviewed. The review stopped before it finished. | grey | red | none | off | incomplete, error |
| GitHub could not confirm the change | ⚪ Not reviewed. The review stopped before it finished. | red | red | none | off | incomplete, error |
| the author asked for no review | ⚪ Not reviewed. The author asked for no review. | grey | green | none | off | skipped, author_asked |
| only documentation changed | ⚪ Not reviewed. Only documentation changed. | grey | green | none | off | skipped, only_docs |

## A repository without a GitHub App

| What happened | First line of the comment | Check | Job | Label | Auto-merge | Outputs |
| --- | --- | --- | --- | --- | --- | --- |
| nothing found | 🟢 No problems found. | no check | green | pulld:ready | off | completed, ready |
| a small remark | 🟢 No problems found. 1 optional note. | no check | green | pulld:ready | off | completed, ready |
| a smaller problem | 🟢 No blocking problems found. 1 smaller problem. | no check | green | pulld:ready | off | completed, ready |
| a problem | 🔴 Fix 1 problem before you merge. | no check | red | pulld:blocked | off | completed, blocked |
| asks for changes, names no problem | 🔴 Please check that you want this change. | no check | red | pulld:blocked | off | completed, blocked |
| a file that a person must read | 🟡 Please read login.ts yourself. No problems found. | no check | green | pulld:needs-review | off | completed, review |
| both reviews found nothing | 🟡 Please read a.ts yourself. No problems found. | no check | green | pulld:needs-review | off | completed, delicate |
| a part of the answer is missing | 🟡 Please run the review again. A part of it is missing. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| wrote text, and no list of problems | 🟡 Please run the review again. A part of it is missing. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, and text that we cannot read | 🟡 Please run the review again. A part of it is missing. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, then the run failed | 🟡 Please run the review again. A part of it is missing. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, GitHub takes no comment | 🟡 Please read this review in the logs. GitHub did not take its comment. | no check | red | pulld:needs-review | off | incomplete, error |
| the security check stopped | 🟡 Please run the review again. The security check did not finish. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| the security check found no free machine | 🟡 Please run the review again. The security check did not finish. | no check | red | pulld:needs-review | off | incomplete, daemon_busy, try again |
| the security check found every machine paused | 🟡 Please run the review again. The security check did not finish. | no check | red | pulld:needs-review | off | incomplete, deferred, try again |
| the security check met a plan limit | 🟡 Please run the review again. The security check did not finish. | no check | green | pulld:needs-review | off | incomplete, provider_capacity, try again |
| the security check wrote text, and no list | 🟡 Please run the review again. A part of it is missing. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| the security check is about another change | 🟡 Please run the review again. The security check did not finish. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| the change is too large | 🟡 Please read the rest yourself. No new problems found in the part reviewed. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| only a generated file is too large | 🟡 Please check that docs/openapi.json matches the code. No problems found in the rest. | no check | green | pulld:needs-review | off | completed, review |
| the change is too large, and needs a security check | 🟡 Please read the rest yourself. No new problems found in the part reviewed. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| the settings could not be read | 🟡 Please read the rest yourself. No problems found in the part reviewed. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| the settings ask for a view of the risk, and there is none | 🟡 Please run the review again. A part of it is missing. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| the settings ask for that view, and GitHub lists no files | 🟡 Please read the rest yourself. No problems found in the part reviewed. | no check | red | pulld:needs-review | off | incomplete, partial_review |
| no machine is free | ⚪ Not reviewed yet. The machine that runs reviews here is busy. | no check | red | none | off | skipped, daemon_busy, try again |
| a person paused every machine | ⚪ Not reviewed yet. Reviews are paused here. | no check | green | none | off | skipped, deferred, try again |
| every machine waits for its plan | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | no check | green | none | off | skipped, deferred, try again |
| no machine is online | ⚪ Not reviewed yet. The machine that runs reviews here is offline. | no check | red | none | off | skipped, daemon_offline, try again |
| the service knows no machine | ⚪ Not reviewed yet. The machine that runs reviews here is offline. | no check | red | none | off | skipped, daemon_offline, try again |
| no machine may take this one | ⚪ Not reviewed. The review could not start. | no check | red | none | off | incomplete, failed |
| reviews are paused | ⚪ Not reviewed yet. Reviews are paused here. | no check | green | none | off | skipped, deferred, try again |
| the reviews of today are used up | ⚪ Not reviewed yet. The reviews for today are used up. | no check | green | none | off | skipped, deferred, try again |
| the last reviews of today are for other changes | ⚪ Not reviewed yet. The last reviews of today are kept for changes with fewer reviews. | no check | green | none | off | skipped, deferred, try again |
| the machine waits for its plan | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | no check | green | none | off | skipped, deferred, try again |
| the machine put it off | ⚪ Not reviewed yet. The machine that runs reviews here is busy. | no check | red | none | off | skipped, deferred, try again |
| a plan limit | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | no check | green | none | off | incomplete, provider_capacity, try again |
| a limit that nobody confirmed | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | no check | red | none | off | incomplete, provider_capacity, try again |
| a plan limit, and the settings require a review | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | no check | red | none | off | incomplete, provider_capacity, try again |
| the reviewer failed | ⚪ Not reviewed. The review stopped before it finished. | no check | red | none | off | incomplete, failed |
| somebody cancelled it | ⚪ Not reviewed. The review stopped before it finished. | no check | red | none | off | incomplete, cancelled |
| the reviewer gave no answer | ⚪ Not reviewed. The review stopped before it finished. | no check | red | none | off | incomplete, failed |
| the connection broke | ⚪ Not reviewed. The review stopped before it finished. | no check | red | none | off | incomplete, error |
| the service refused it | ⚪ Not reviewed. The review stopped before it finished. | no check | red | none | off | incomplete, error |
| GitHub could not confirm the change | ⚪ Not reviewed. The review stopped before it finished. | no check | red | none | off | incomplete, error |
| the author asked for no review | ⚪ Not reviewed. The author asked for no review. | no check | green | none | off | skipped, author_asked |
| only documentation changed | ⚪ Not reviewed. Only documentation changed. | no check | green | none | off | skipped, only_docs |

## An earlier review found a problem, and it is still open

| What happened | First line of the comment | Check | Job | Label | Auto-merge | Outputs |
| --- | --- | --- | --- | --- | --- | --- |
| nothing found | 🟡 Please check 1 earlier problem. | grey | green | pulld:needs-review | off | completed, review |
| a small remark | 🟡 Please check 1 earlier problem. | grey | green | pulld:needs-review | off | completed, review |
| a smaller problem | 🟡 Please check 1 earlier problem. | grey | green | pulld:needs-review | off | completed, review |
| a problem | 🔴 Fix 1 problem before you merge. | red | red | pulld:blocked | off | completed, blocked |
| asks for changes, names no problem | 🔴 Please check that you want this change. | red | red | pulld:blocked | off | completed, blocked |
| a file that a person must read | 🟡 Please check 1 earlier problem. | grey | green | pulld:needs-review | off | completed, review |
| both reviews found nothing | 🟡 Please check 1 earlier problem. | grey | green | pulld:needs-review | off | completed, delicate |
| a part of the answer is missing | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:blocked | off | incomplete, partial_review |
| wrote text, and no list of problems | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:blocked | off | incomplete, partial_review |
| wrote a remark, and text that we cannot read | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:blocked | off | incomplete, partial_review |
| wrote a remark, then the run failed | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:blocked | off | incomplete, partial_review |
| wrote a remark, GitHub takes no comment | 🟡 Please read this review in the logs. GitHub did not take its comment. | red | red | pulld:blocked | off | incomplete, error |
| the security check stopped | 🟡 Please check 1 earlier problem. The security check did not finish. | red | red | pulld:blocked | off | incomplete, partial_review |
| the security check found no free machine | 🟡 Please check 1 earlier problem. The security check did not finish. | red | red | pulld:blocked | off | incomplete, daemon_busy, try again |
| the security check found every machine paused | 🟡 Please check 1 earlier problem. The security check did not finish. | red | red | pulld:blocked | off | incomplete, deferred, try again |
| the security check met a plan limit | 🟡 Please check 1 earlier problem. The security check did not finish. | red | red | pulld:blocked | off | incomplete, provider_capacity, try again |
| the security check wrote text, and no list | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:blocked | off | incomplete, partial_review |
| the security check is about another change | 🟡 Please check 1 earlier problem. The security check did not finish. | red | red | pulld:blocked | off | incomplete, partial_review |
| the change is too large | 🟡 Please check 1 earlier problem. This review did not read everything. | red | red | pulld:blocked | off | incomplete, partial_review |
| only a generated file is too large | 🟡 Please check 1 earlier problem. | grey | green | pulld:needs-review | off | completed, review |
| the change is too large, and needs a security check | 🟡 Please check 1 earlier problem. This review did not read everything. | red | red | pulld:blocked | off | incomplete, partial_review |
| the settings could not be read | 🟡 Please check 1 earlier problem. This review did not read everything. | red | red | pulld:blocked | off | incomplete, partial_review |
| the settings ask for a view of the risk, and there is none | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:blocked | off | incomplete, partial_review |
| the settings ask for that view, and GitHub lists no files | 🟡 Please check 1 earlier problem. This review did not read everything. | red | red | pulld:blocked | off | incomplete, partial_review |
| no machine is free | ⚪ Not reviewed yet. The machine that runs reviews here is busy. | red | red | pulld:blocked | off | skipped, daemon_busy, try again |
| a person paused every machine | ⚪ Not reviewed yet. Reviews are paused here. | red | red | pulld:blocked | off | skipped, deferred, try again |
| every machine waits for its plan | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | red | red | pulld:blocked | off | skipped, deferred, try again |
| no machine is online | ⚪ Not reviewed yet. The machine that runs reviews here is offline. | red | red | pulld:blocked | off | skipped, daemon_offline, try again |
| the service knows no machine | ⚪ Not reviewed yet. The machine that runs reviews here is offline. | red | red | pulld:blocked | off | skipped, daemon_offline, try again |
| no machine may take this one | ⚪ Not reviewed. The review could not start. | red | red | pulld:blocked | off | incomplete, failed |
| reviews are paused | ⚪ Not reviewed yet. Reviews are paused here. | red | red | pulld:blocked | off | skipped, deferred, try again |
| the reviews of today are used up | ⚪ Not reviewed yet. The reviews for today are used up. | red | red | pulld:blocked | off | skipped, deferred, try again |
| the last reviews of today are for other changes | ⚪ Not reviewed yet. The last reviews of today are kept for changes with fewer reviews. | red | red | pulld:blocked | off | skipped, deferred, try again |
| the machine waits for its plan | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | red | red | pulld:blocked | off | skipped, deferred, try again |
| the machine put it off | ⚪ Not reviewed yet. The machine that runs reviews here is busy. | red | red | pulld:blocked | off | skipped, deferred, try again |
| a plan limit | The earlier comment stays, with a note. | red | red | pulld:blocked | off | incomplete, provider_capacity, try again |
| a limit that nobody confirmed | The earlier comment stays, with a note. | red | red | pulld:blocked | off | incomplete, provider_capacity, try again |
| a plan limit, and the settings require a review | The earlier comment stays, with a note. | red | red | pulld:blocked | off | incomplete, provider_capacity, try again |
| the reviewer failed | ⚪ Not reviewed. The review stopped before it finished. | red | red | pulld:blocked | off | incomplete, failed |
| somebody cancelled it | ⚪ Not reviewed. The review stopped before it finished. | red | red | pulld:blocked | off | incomplete, cancelled |
| the reviewer gave no answer | ⚪ Not reviewed. The review stopped before it finished. | red | red | pulld:blocked | off | incomplete, failed |
| the connection broke | ⚪ Not reviewed. The review stopped before it finished. | red | red | pulld:blocked | off | incomplete, error |
| the service refused it | ⚪ Not reviewed. The review stopped before it finished. | red | red | pulld:blocked | off | incomplete, error |
| GitHub could not confirm the change | ⚪ Not reviewed. The review stopped before it finished. | red | red | pulld:blocked | off | incomplete, error |
| the author asked for no review | ⚪ Not reviewed. The author asked for no review. | red | red | pulld:blocked | off | incomplete, author_asked |
| only documentation changed | 🟡 Please check 1 earlier problem. | grey | green | pulld:needs-review | off | completed, review |

## Pulldemon turned on auto-merge for the last commit

| What happened | First line of the comment | Check | Job | Label | Auto-merge | Outputs |
| --- | --- | --- | --- | --- | --- | --- |
| nothing found | 🟢 No problems found. | green | green | pulld:ready | on | completed, ready |
| a small remark | 🟢 No problems found. 1 optional note. | green | green | pulld:ready | on | completed, ready |
| a smaller problem | 🟢 No blocking problems found. 1 smaller problem. | green | green | pulld:ready | off | completed, ready |
| a problem | 🔴 Fix 1 problem before you merge. | red | red | pulld:blocked | off | completed, blocked |
| asks for changes, names no problem | 🔴 Please check that you want this change. | red | red | pulld:blocked | off | completed, blocked |
| a file that a person must read | 🟡 Please read login.ts yourself. No problems found. | green | green | pulld:needs-review | off | completed, review |
| both reviews found nothing | 🟡 Please read a.ts yourself. No problems found. | green | green | pulld:needs-review | off | completed, delicate |
| a part of the answer is missing | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| wrote text, and no list of problems | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, and text that we cannot read | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, then the run failed | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| wrote a remark, GitHub takes no comment | 🟡 Please read this review in the logs. GitHub did not take its comment. | red | red | pulld:needs-review | off | incomplete, error |
| the security check stopped | 🟡 Please run the review again. The security check did not finish. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the security check found no free machine | 🟡 Please run the review again. The security check did not finish. | red | red | pulld:needs-review | off | incomplete, daemon_busy, try again |
| the security check found every machine paused | 🟡 Please run the review again. The security check did not finish. | red | red | pulld:needs-review | off | incomplete, deferred, try again |
| the security check met a plan limit | 🟡 Please run the review again. The security check did not finish. | grey | green | pulld:needs-review | off | incomplete, provider_capacity, try again |
| the security check wrote text, and no list | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the security check is about another change | 🟡 Please run the review again. The security check did not finish. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the change is too large | 🟡 Please read the rest yourself. No new problems found in the part reviewed. | red | red | pulld:needs-review | off | incomplete, partial_review |
| only a generated file is too large | 🟡 Please check that docs/openapi.json matches the code. No problems found in the rest. | green | green | pulld:needs-review | off | completed, review |
| the change is too large, and needs a security check | 🟡 Please read the rest yourself. No new problems found in the part reviewed. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the settings could not be read | 🟡 Please read the rest yourself. No problems found in the part reviewed. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the settings ask for a view of the risk, and there is none | 🟡 Please run the review again. A part of it is missing. | red | red | pulld:needs-review | off | incomplete, partial_review |
| the settings ask for that view, and GitHub lists no files | 🟡 Please read the rest yourself. No problems found in the part reviewed. | red | red | pulld:needs-review | off | incomplete, partial_review |
| no machine is free | ⚪ Not reviewed yet. The machine that runs reviews here is busy. | red | red | none | off | skipped, daemon_busy, try again |
| a person paused every machine | ⚪ Not reviewed yet. Reviews are paused here. | grey | green | none | off | skipped, deferred, try again |
| every machine waits for its plan | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | grey | green | none | off | skipped, deferred, try again |
| no machine is online | ⚪ Not reviewed yet. The machine that runs reviews here is offline. | red | red | none | off | skipped, daemon_offline, try again |
| the service knows no machine | ⚪ Not reviewed yet. The machine that runs reviews here is offline. | red | red | none | off | skipped, daemon_offline, try again |
| no machine may take this one | ⚪ Not reviewed. The review could not start. | red | red | none | off | incomplete, failed |
| reviews are paused | ⚪ Not reviewed yet. Reviews are paused here. | grey | green | none | off | skipped, deferred, try again |
| the reviews of today are used up | ⚪ Not reviewed yet. The reviews for today are used up. | grey | green | none | off | skipped, deferred, try again |
| the last reviews of today are for other changes | ⚪ Not reviewed yet. The last reviews of today are kept for changes with fewer reviews. | grey | green | none | off | skipped, deferred, try again |
| the machine waits for its plan | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | grey | green | none | off | skipped, deferred, try again |
| the machine put it off | ⚪ Not reviewed yet. The machine that runs reviews here is busy. | red | red | none | off | skipped, deferred, try again |
| a plan limit | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | grey | green | none | off | incomplete, provider_capacity, try again |
| a limit that nobody confirmed | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | red | red | none | off | incomplete, provider_capacity, try again |
| a plan limit, and the settings require a review | ⚪ Not reviewed. The plan that runs reviews here reached its limit. | red | red | none | off | incomplete, provider_capacity, try again |
| the reviewer failed | ⚪ Not reviewed. The review stopped before it finished. | red | red | none | off | incomplete, failed |
| somebody cancelled it | ⚪ Not reviewed. The review stopped before it finished. | red | red | none | off | incomplete, cancelled |
| the reviewer gave no answer | ⚪ Not reviewed. The review stopped before it finished. | red | red | none | off | incomplete, failed |
| the connection broke | ⚪ Not reviewed. The review stopped before it finished. | grey | red | none | off | incomplete, error |
| the service refused it | ⚪ Not reviewed. The review stopped before it finished. | grey | red | none | off | incomplete, error |
| GitHub could not confirm the change | ⚪ Not reviewed. The review stopped before it finished. | red | red | none | off | incomplete, error |
| the author asked for no review | ⚪ Not reviewed. The author asked for no review. | grey | green | none | off | skipped, author_asked |
| only documentation changed | ⚪ Not reviewed. Only documentation changed. | grey | green | none | off | skipped, only_docs |
