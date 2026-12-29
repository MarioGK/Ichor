# Find an Ichor control

[Handbook](README.md) · [Permission tables](reference.md) · [Approval limits](recovery.md#option-c) · [Exclusions](#exclusions)

Choose a task below or search this page for a control or synonym. Global Settings links open Ichor. For workspace routes, replace `{project}` or `:workspace` and any quest placeholder with the corresponding IDs in Ichor. A lone `#` opens home.

## How to read a result

**Current** is the saved choice or observed state. **Effective** is what applies after inheritance, overrides and availability checks. For example, a quest can override a workspace model. Check the evidence, observation time and freshness. A stale quota sample cannot prove capacity. Device preferences need verified evidence from that device. Missing evidence leaves the result unknown.

The audience is a starting point. [Access checks](../../src/capabilities/access.ts) also consider the session, workspace, target and privacy. Choices list static labels only. Check the control for available options and current restrictions.

The [read-only registry](../../src/capabilities/registry.ts) supports [inspection](../../src/capabilities/read.ts) and [comparing proposals](../../src/capabilities/preview.ts). A preview writes nothing. Risk and reversibility describe the underlying operation. Manual means restoring the prior choice yourself, undo indicates a reversal path and none means no reversal is specified. Policy eligibility grants no authority.

## Find by intent

<a id="workspace"></a>
### Choose models, set limits or configure workspace delivery

- [When a model has reached its limit or is busy](#setting.god.models.fallback) · workspace — quota, capacity, limit, replace, switch, fallback, ask me, only with a rule, wait, go on with another
- [Party assignment order](#order.project.partyOrder) · workspace
- [The God](#setting.god.models.god) · workspace — model, ai, claude, gpt, provider, account, thinking effort, primary, route
- [god alternatives](#control.models.allowed.god) · workspace — allow, reorder, backup, remove
- [The Leader](#setting.god.models.leader) · workspace — model, ai, plan, provider, account, thinking effort, primary, route
- [leader alternatives](#control.models.allowed.leader) · workspace — allow, reorder, backup, remove
- [Override the quest leader](#order.quest.model.leader) · quest
- [The party](#setting.god.models.party) · workspace — model, ai, builder, worker, auto, configured, order, routing, teach, provider, account, thinking effort, primary, route
- [party alternatives](#order.project.allowed.party) · workspace — allow, reorder, backup, remove
- [Override the quest party](#order.quest.model.party) · quest
- [The Angel](#setting.god.models.judge) · workspace — model, ai, check, test, provider, account, thinking effort, primary, route
- [Angel alternatives](#control.models.allowed.judge) · workspace — allow, reorder, backup, remove
- [Override the quest Angel](#order.quest.model.judge) · quest
- [The helpers](#setting.god.models.helper) · workspace — model, ai, small, provider, account, thinking effort, primary, route
- [helper alternatives](#control.models.allowed.helper) · workspace — allow, reorder, backup, remove
- [Override the quest helper](#order.quest.model.helper) · quest
- [Ready sets](#setting.god.models.sets) · workspace — preset, balanced, best, saving, quick
- [Voice delivery](#setting.god.models.voiceDelivery) · workspace — voice, audio, sound, recording, stt, transcript, model, route, delivery, opus, direct
- [Name](#setting.god.general.name) · workspace — title, rename
- [Repository](#setting.god.general.url) · workspace — git, github, address, url
- [Main branch](#setting.god.general.branch) · workspace — git, master, trunk
- [After the Angel approves](#setting.god.live.push) · workspace — deploy, release, merge, automatic, approve, ask, quest, passed
- [Live version address](#setting.god.live.site) · workspace — health, url, live, site, deploy, check, version
- [Your earlier words](#setting.god.teach.words) · workspace — routing, instructions, rules, which, model, for, what, text
- [Archive this God](#setting.god.archive.archive) · workspace — remove, delete, hide, end, stop, close
- [Additional repositories](#setting.god.general.repos) · workspace — multi, repo, repositories, extra, companion
- [In the archive](#setting.ichor.archive.back) · global — archived, restore, hidden, old, workspace
- [Picture](#setting.god.general.logo) · workspace — logo, icon, image, sigil, avatar, upload
- [Add a workspace](#order.project) · global
- [The Ichor app at GitHub](#setting.ichor.github.app) · global — key, token, install, repository, access, permission
- [Model rules](#setting.god.teach.cards) · workspace — neon, astra, opus, sonnet, deepseek, which, model, rules, examples, routing
- [Try it](#setting.god.teach.try) · workspace — test, preview, try, wish, routing, model, rules
- [Allow a Party model here](#order.teach.allow.workspace) · workspace
- [Model rules](#setting.ichor.teach.cards) · global — neon, astra, opus, sonnet, deepseek, which, model, rules, examples, routing
- [Try it](#setting.ichor.teach.try) · global — test, preview, try, wish, routing, model, rules
- [Allow a Party model across active workspaces](#order.teach.allow.global) · global
- [Start fresh](#order.fresh.after) · workspace
- [Quota remaining](#control.quota) · global — usage, limit, busy, account
- [Favorite models](#order.model.star) · global
- [Check model hearing](#order.model.hear) · global

<a id="fleet"></a>
### Check worker capacity or manage rentals

- [Where it may work](#setting.god.servers.rule) · workspace — machine server only not any
- [These servers](#setting.god.servers.servers) · workspace — machine list
- [Your servers](#setting.ichor.servers.use) · server — pause machine on off delta gamma
- [Add a server](#setting.ichor.servers.add) · global — new machine ssh
- [Take a server out](#setting.ichor.servers.remove) · global — delete remove machine
- [Rent when yours are full](#setting.ichor.rent.on) · global — agent 37 cloud automatic renting
- [Most money in a day](#setting.ichor.rent.day_usd) · global — limit cost budget dollars price
- [Most money in a month](#setting.ichor.rent.month_usd) · global — limit cost budget dollars price
- [Kind of machine](#setting.ichor.rent.type) · global — shared vm performance fast dedicated
- [Size](#setting.ichor.rent.size) · global — cpu cores processors memory ram gb big small
- [Disk of each](#setting.ichor.rent.disk_gb) · global — size storage gb space
- [Machines now](#setting.ichor.rent.machines) · global — agent37 list awake asleep instances copy ip tailscale wake sleep terminal diagnostics logs usage savings models
- [All Gods together in a day](#setting.ichor.rent.all_day_usd) · global — limit cost budget dollars total
- [All Gods together in a month](#setting.ichor.rent.all_month_usd) · global — limit cost budget dollars total
- [Tools on a machine](#setting.ichor.rent.tools) · global — image versions programs docker codex opencode claude browser
- [What they are for](#setting.ichor.rent.use) · global — purpose compile testing agents
- [Adaptive scheduling](#setting.ichor.rent.adaptive) · global — forecast prewarm speed cost capacity balance
- [Wait for your own servers](#setting.ichor.rent.wait_s) · global — patience seconds delay
- [Sleep when idle for](#setting.ichor.rent.idle_min) · global — pause idle time minutes
- [Delete after sleeping for](#setting.ichor.rent.delete_days) · global — remove days end
- [Stop everything now](#setting.ichor.rent.stop) · global — emergency sleep all halt end delete
- [May use rented machines](#setting.god.rent.on) · workspace — agent 37 cloud rent
- [Most money in a day](#setting.god.rent.day_usd) · workspace — limit cost budget dollars
- [Most money in a month](#setting.god.rent.month_usd) · workspace — limit cost budget dollars
- [Kind of machine](#setting.god.rent.type) · workspace — shared vm performance fast dedicated
- [Size](#setting.god.rent.size) · workspace — cpu cores processors memory ram gb big small
- [Disk of each](#setting.god.rent.disk_gb) · workspace — size storage gb space
- [Its machines](#setting.god.rent.machines) · workspace — list awake asleep
- [Key of Agent 37](#setting.god.rent.key) · workspace — api key token account wallet
- [Rent alongside owned machines](#order.rent.always) · global
- [What they are for](#order.rent.of.use) · workspace
- [Adaptive scheduling](#order.rent.of.adaptive) · workspace
- [Wait for your own servers](#order.rent.of.wait_s) · workspace
- [Sleep when idle for](#order.rent.of.idle_min) · workspace
- [Delete after sleeping for](#order.rent.of.delete_days) · workspace
- [Rent alongside owned machines](#order.rent.of.always) · workspace
- [Worker capacity](#control.fleet.capacity) · server — offline, memory, disk, load, slots, reserved
- [Who joined](#order.agent.list) · server
- [Settle quiet threads](#order.server.quiet) · server
- [Message a quest agent](#order.agent.say) · quest
- [Sleep after work](#order.rent.sleep) · server

<a id="work"></a>
### Manage people, files, memory, skills and routines

- [Who shares this God](#setting.god.people.people) · workspace — People, members, users, team, share, access, remove, role, owner, promote, demote, permissions
- [Let somebody in](#setting.god.people.add) · workspace — People, invite, email, member, owner, person, share, access, role
- [Cancel pending invitation](#order.people.unadd) · workspace
- [Take out a workspace member](#order.people.remove) · workspace
- [Promote or demote a project Owner](#order.people.role) · workspace
- [Grant project ownership by invitation](#order.people.inviteOwner) · workspace
- [What it remembers](#setting.god.memory.known) · workspace — Memory, memory, notes, facts, forget, delete
- [Tell it something to remember](#setting.god.memory.add) · workspace — Memory, note, fact, remember, add
- [Start fresh](#setting.god.memory.fresh) · workspace — Memory, reset, new, conversation, clear, restart
- [Forget a saved fact](#order.memory.forget) · workspace
- [Forget a Leader’s memory or skill](#order.leader.forget) · workspace
- [Shared repository](#setting.ichor.folder.home) · global — God’s folder, git, home, skills, plans, instructions, address, local, files, shared, library
- [Open a God’s local files](#order.home.local) · workspace
- [Browse shared library](#order.home.list) · global
- [Compare shared file versions](#order.home.read) · global
- [Inspect shared file history](#order.home.history) · global
- [Edit shared instructions, skills or plans](#order.home.save) · global
- [Take back a shared commit](#order.home.takeBack) · global
- [Refresh shared library](#order.home.refresh) · global
- [Skills library](#setting.ichor.skills.library) · global — Skills, skills, proposals, worker, copies, mcp, review, library, waiting, approval, scan
- [Review skills](#order.skills.list) · global
- [Check the T3 MCP gateway](#order.skills.gateway) · global — Check MCP, MCP ready, MCP issue, Check gateway
- [Check servers for skills](#order.skills.look) · global
- [Compare skill instructions](#order.skills.text) · global
- [Make a skill from a delivered quest](#order.skills.draft) · quest
- [Accept a reviewed skill](#order.skills.accept) · global
- [Take a server’s copy of a skill](#order.skills.take) · global
- [Schedules](#setting.ichor.schedules.schedules) · global — Schedules, habit, schedule, cron, repeat, every, day, recurring, routines, recurring, wishes, tidy, improve, nightly, clean, undo, care, nightly, care, schedules
- [Schedules](#setting.god.routines.schedules) · workspace — Routines and care, habit, schedule, cron, repeat, every, day, recurring, routines, recurring, wishes, tidy, improve, nightly, clean, undo, care, nightly, care, schedules
- [Care at night](#setting.god.routines.night) · workspace — Routines and care, tidy, improve, nightly, automatic, off, quota
- [Configure memory, learning or thread cleanup](#order.schedule) · global — interval, days, time zone, effort, nightly
- [Edit a recurring wish schedule](#order.habit) · workspace — repeat, routine model, thinking effort, pause
- [Delete recurring wish](#order.habit.gone) · workspace
- [Run now](#order.schedule.run) · global
- [Take back routine changes](#order.routine.undo) · global
- [Review a care proposal](#order.suggestion) · workspace
- [Private priorities and to-do reminders](#order.todo) · workspace — after a quest, follow up, remind, private priorities

<a id="policies"></a>
### Manage standing policies

- [Inspect standing policies](#control.policy.inspect) · workspace — automation, policies, inspect
- [Draft a standing policy](#control.policy.draft) · workspace — automation, policies, draft
- [Edit a standing policy](#control.policy.edit) · workspace — automation, policies, edit
- [Review a standing policy](#control.policy.review) · workspace — automation, policies, review
- [Authorize a standing policy](#control.policy.authorize) · workspace — automation, policies, authorize
- [Pause a standing policy](#control.policy.pause) · workspace — automation, policies, pause
- [Revoke a standing policy](#control.policy.revoke) · workspace — automation, policies, revoke
- [Undo a policy change](#control.policy.undo) · workspace — automation, policies, undo

<a id="personal"></a>
### Adjust personal and device preferences

- [Enter](#setting.ichor.you.enter) · device — You, return, key, send, new, line, write, shift
- [God chat quest updates](#setting.ichor.you.godCaptionStyle) · personal — You, caption, fold, header, side, flag, notification, toast, quest, update, workspace
- [Signed in as](#setting.ichor.you.account) · personal — You, account, email, user, profile
- [Sign out](#setting.ichor.you.out) · personal — You, logout, leave
- [Download your data](#setting.ichor.you.data) · personal — You, export, backup, json, save, copy
- [Notify this device when Ichor is closed](#setting.ichor.notifications.on) · device — Notifications, push, alert, bell, message, phone
- [When something needs me](#setting.ichor.notifications.needs) · device — Notifications, question, waiting, ask
- [When something is live](#setting.ichor.notifications.live) · device — Notifications, delivered, finished, done
- [When somebody answers me or calls me by name](#setting.ichor.notifications.called) · device — Notifications, mention, at
- [Quiet hours](#setting.ichor.notifications.quiet) · device — Notifications, night, sleep, silent, do, not, disturb
- [From](#setting.ichor.notifications.from) · device — Notifications, quiet, hours, begin, night
- [To](#setting.ichor.notifications.to) · device — Notifications, quiet, hours, end, morning
- [Send a test](#setting.ichor.notifications.test) · device — Notifications, try, check
- [Size of what you read](#setting.ichor.look.read) · device — Look and sound, text, font, letters, large, big, zoom, eyes
- [Strength of effects](#setting.ichor.look.strength) · device — Look and sound, motion, animation, movement, calm, wild, vibration
- [Sounds](#setting.ichor.look.sound) · device — Look and sound, audio, mute, noise
- [Loudness](#setting.ichor.look.volume) · device — Look and sound, volume, audio
- [All effects](#setting.ichor.look.all) · device — Look and sound, sample, test, try, preview, moment, play
- [Show effects anyway](#control.effects.anyway) · device — effects.anyway
- [Voice message playback speed](#control.voice.speed) · device — voice.speed
- [Words I use](#setting.ichor.voice.words) · global — Voice, dictation, vocabulary, spelling, names, speech, dictionary, microphone, speak, talk
- [What is new](#setting.ichor.about.version) · global — About, release, update, version, changes, history
- [Where your data is](#setting.ichor.about.data) · global — About, store, terrascale, database, saved
- [Keys](#setting.ichor.about.keys) · global — About, secret, token, api, password, missing
- [Project priorities](#order.inbox.priority) · personal — inbox.priority

<a id="actions"></a>
### Navigate, chat or move a quest forward

- [Approve plan](#move.go) · quest — quest go
- [Request plan changes](#move.change) · quest — quest change
- [Stop quest](#move.stop) · quest — quest stop
- [Approve release](#move.push) · quest — quest push
- [Pause quest](#move.pause) · quest — quest pause
- [Resume quest](#move.resume) · quest — quest resume
- [Try again](#move.again) · quest — quest again
- [Start anyway](#move.anyway) · quest — quest anyway
- [This one first](#move.first) · quest — quest first
- [Choose fallback model](#move.model) · quest — quest model
- [Refine quest](#move.say) · quest — quest say
- [Join quests](#move.join) · quest — quest join
- [Make a follow-up quest](#move.later) · quest — quest later
- [Use report suggestion](#move.make) · quest — quest make
- [Take it back](#move.back) · quest — quest back
- [Preview Try again](#order.quest.retryPreview) · quest — quest retryPreview
- [Watch or unwatch a quest](#order.quest.watch) · quest — quest watch
- [Set or clear a quest deadline](#order.quest.deadline) · quest — quest deadline
- [Reject quest](#control.quest.reject) · quest — quest reject
- [Answer recovery question](#control.quest.help) · quest — quest help
- [Retry without a reply](#control.quest.help.retry) · quest — quest help retry
- [Roll back a broken release](#control.quest.back.broken) · quest — quest back broken
- [Cancel take-back](#control.quest.back.cancel) · quest — quest back cancel
- [Confirm take-back](#control.quest.back.confirm) · quest — quest back confirm
- [Separate bundled changes](#control.quest.back.quest) · quest — quest back quest
- [Bring back with repairs](#control.quest.back.repair) · quest — quest back repair
- [Chat about this quest](#control.chat.quest) · quest — chat quest
- [Answer a question](#order.answer) · quest — answer
- [Send a wish](#order.say) · workspace — say
- [Load older messages](#order.older) · workspace — older
- [Load older quests](#order.quests.older) · workspace — quests older
- [Search Ichor](#order.search) · global — search
- [Open a decision result](#control.search.decision) · global — search decision
- [Open a decision’s source conversation](#control.search.source) · global — search source
- [Retry failed note](#order.note.retry) · workspace — note retry
- [Post a History note](#order.tavern) · workspace — tavern
- [Rename Leader](#order.leader.name) · workspace — leader name
- [Change Leader specialty](#order.leader.field) · workspace — leader field
- [Choose Leader face](#order.leader.avatar) · workspace — leader avatar
- [Archive Leader](#order.leader.archive) · workspace — leader archive
- [Restore Leader](#order.leader.restore) · workspace — leader restore
- [Continue your plan](#order.brainstorm.resume) · personal — brainstorm resume
- [Use a quest as a template](#order.brainstorm.template) · personal — brainstorm template
- [Saved plans](#order.brainstorm.list) · personal — brainstorm list
- [Resume saved wish](#order.brainstorm.get) · personal — brainstorm get
- [Plan first](#order.brainstorm.send) · personal — brainstorm send
- [Retry planning](#order.brainstorm.retry) · personal — brainstorm retry
- [Acknowledge a plan review](#order.brainstorm.reviewed) · personal — brainstorm reviewed
- [Start reviewed plan](#order.brainstorm.start) · personal — brainstorm start
- [Got it](#order.news) · personal — news
- [All Gods](#control.nav.home) · global — nav home
- [Open menu](#control.nav.menu) · global — nav menu
- [Open workspace](#control.nav.workspace) · workspace — nav workspace
- [God chat](#control.nav.chat) · workspace — nav chat
- [Quest board](#control.nav.board) · workspace — nav board
- [To-do list](#control.nav.todo) · workspace — nav todo
- [Heroes](#control.nav.leaders) · workspace — nav leaders
- [Trophies](#control.nav.trophies) · workspace — nav trophies
- [History](#control.nav.history) · workspace — nav history
- [Open quest](#control.nav.quest) · quest — nav quest
- [Agents overview](#control.nav.agents) · global — nav agents
- [Agent thread](#control.nav.agent) · quest — nav agent
- [God turn](#control.nav.god) · workspace — nav god
- [Inbox](#control.nav.inbox) · global — nav inbox
- [Open alert](#control.inbox.entry) · global — inbox entry
- [Filter questions](#control.inbox.questions) · global — inbox questions
- [Filter decisions](#control.inbox.decisions) · global — inbox decisions
- [What this answer unblocks](#control.inbox.impact) · global — inbox impact
- [Show all](#control.inbox.more) · global — inbox more
- [Next decision](#control.chat.next) · workspace — chat next
- [Expand or collapse a reply](#control.chat.fold) · workspace — chat fold
- [Jump to first unread](#control.chat.unread) · workspace — chat unread
- [Retry unread](#control.chat.retryUnread) · workspace — chat retryUnread
- [Latest messages](#control.chat.latest) · workspace — chat latest
- [Original message](#control.chat.replyTarget) · workspace — chat replyTarget
- [Open citation](#control.chat.citation) · workspace — chat citation
- [Sources](#control.plan.sources) · personal — plan sources
- [Read Plan first reasoning](#control.plan.reasoning) · personal — plan reasoning
- [Review proposed quests](#control.plan.review) · personal — plan review
- [Earlier plan reviews](#control.plan.history) · personal — plan history
- [Revisit choices](#control.plan.revisit) · personal — plan revisit
- [Open delivery recovery](#control.quest.deliveryRecovery) · quest — quest deliveryRecovery
- [Older cleanup runs](#control.schedule.runs.more) · global — schedule runs more
- [All cleanup runs](#control.schedule.runs.all) · global — schedule runs all
- [Fewer cleanup runs](#control.schedule.runs.fewer) · global — schedule runs fewer
- [Quest details](#control.quest.details) · quest — quest details
- [Problems found](#control.quest.findings) · quest — quest findings
- [Changes](#control.quest.changes) · quest — quest changes
- [Task changes](#control.quest.diff.task) · quest — quest diff task
- [Commit changes](#control.quest.diff.commit) · quest — quest diff commit
- [Agents](#control.quest.agents) · quest — quest agents
- [Proof](#control.quest.proof) · quest — quest proof
- [Compare pictures](#control.quest.shots) · quest — quest shots
- [Review delivery](#control.quest.release) · quest — quest release
- [Try live version](#control.quest.try) · quest — quest try

## Choose models, set limits or configure workspace delivery

<a id="setting.god.models.fallback"></a>
### When a model has reached its limit or is busy
Choose when another model can take over.
- **Where** `#w/{project}/setup/models/fallback` · workspace · member
- **Access** Only Ask me (`ask`) can run under a [standing policy](automation.md#standing-policies).
- **Choices** Only with a rule · Ask me · Go on with another
- **Effect** Ask me waits for a choice or recovery. Clearing switches only for a matching rule without an explicit override. Automatic can borrow another role’s model except for Angel reviews.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** yes
- **Sources** `order.project:fallback`, `setting.god.models.fallback`

<a id="order.project.partyOrder"></a>
### Party assignment order

- **Where** `#w/{project}/setup/models/party` · workspace · global owner
- **Choices** Auto · Configured order
- **Effect** Choose Auto or Configured order in Party settings. Configured order bypasses Teach cards for future assignments and retries.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.project:partyOrder`, `control.models.partyOrder`

<a id="setting.god.models.god"></a>
### The God
Listens to you and makes quests of your wishes.
- **Where** `#w/{project}/setup/models/god` · workspace · member
- **Choices** No fixed list
- **Effect** Understanding you matters more here than speed.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.primary.god`, `order.project:models`, `setting.god.models.god`

<a id="control.models.allowed.god"></a>
### god alternatives

- **Where** `#w/{project}/setup/models/god` · workspace · member
- **Choices** No fixed list
- **Effect** Supply up to 20 routes in order. Effort variants share quota. Listing only the primary prevents borrowing. An Angel never borrows.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.allowed.god`

<a id="setting.god.models.leader"></a>
### The Leader
Plans a quest and leads its party.
- **Where** `#w/{project}/setup/models/leader` · workspace · member
- **Choices** No fixed list
- **Effect** A good plan saves many tries, so take a strong one.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.primary.leader`, `setting.god.models.leader`

<a id="control.models.allowed.leader"></a>
### leader alternatives

- **Where** `#w/{project}/setup/models/leader` · workspace · member
- **Choices** No fixed list
- **Effect** Supply up to 20 routes in order. Effort variants share quota. Listing only the primary prevents borrowing. An Angel never borrows.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.allowed.leader`

<a id="order.quest.model.leader"></a>
### Override the quest leader

- **Where** `#w/{project}/setup/models/leader` · quest · global owner
- **Choices** Use workspace choice
- **Effect** Override this quest until cleared. Clearing returns to workspace routing. A matching model wait can reopen work.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.quest.model.leader`, `order.quest.model`, `order.quest.model:id`, `order.quest.model:tier`, `order.quest.model:model`, `order.quest.model:leader`

<a id="setting.god.models.party"></a>
### The party
Builds and tests. It does most of the work.
- **Where** `#w/{project}/setup/models/party` · workspace · member
- **Access** A [standing policy](automation.md#standing-policies) can select only a reviewed, allowed and available Party route.
- **Choices** No fixed list
- **Effect** This one uses most of your quota.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** yes
- **Sources** `control.models.primary.party`, `setting.god.models.party`

<a id="order.project.allowed.party"></a>
### party alternatives

- **Where** `#w/{project}/setup/models/party` · workspace · member
- **Choices** No fixed list
- **Effect** Supply up to 20 routes in order. Effort variants share quota. Listing only the primary prevents borrowing. An Angel never borrows.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.allowed.party`, `order.project:allowed`

<a id="order.quest.model.party"></a>
### Override the quest party

- **Where** `#w/{project}/setup/models/party` · quest · global owner
- **Choices** Use workspace choice
- **Effect** Override this quest until cleared. Clearing returns to workspace routing. A matching model wait can reopen work.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.quest.model.party`, `order.quest.model:party`

<a id="setting.god.models.judge"></a>
### The Angel
Verifies the requested work before it goes live.
- **Where** `#w/{project}/setup/models/judge` · workspace · member
- **Choices** No fixed list
- **Effect** DeepSeek Flash is the default. Choose a model available on beta for reviews.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.primary.judge`, `setting.god.models.judge`

<a id="control.models.allowed.judge"></a>
### Angel alternatives

- **Where** `#w/{project}/setup/models/judge` · workspace · member
- **Choices** No fixed list
- **Effect** Supply up to 20 routes in order. Effort variants share quota. Listing only the primary prevents borrowing. An Angel never borrows.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.allowed.judge`

<a id="order.quest.model.judge"></a>
### Override the quest Angel

- **Where** `#w/{project}/setup/models/judge` · quest · global owner
- **Choices** Use workspace choice
- **Effect** Override this quest until cleared. Clearing returns to workspace routing. A matching model wait can reopen work.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.quest.model.judge`, `order.quest.model:judge`

<a id="setting.god.models.helper"></a>
### The helpers
Do small jobs on the side.
- **Where** `#w/{project}/setup/models/helper` · workspace · member
- **Choices** No fixed list
- **Effect** A quick and cheap one is enough.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.primary.helper`, `setting.god.models.helper`

<a id="control.models.allowed.helper"></a>
### helper alternatives

- **Where** `#w/{project}/setup/models/helper` · workspace · member
- **Choices** No fixed list
- **Effect** Supply up to 20 routes in order. Effort variants share quota. Listing only the primary prevents borrowing. An Angel never borrows.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.allowed.helper`

<a id="order.quest.model.helper"></a>
### Override the quest helper

- **Where** `#w/{project}/setup/models/helper` · quest · global owner
- **Choices** Use workspace choice
- **Effect** Override this quest until cleared. Clearing returns to workspace routing. A matching model wait can reopen work.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.quest.model.helper`, `order.quest.model:helper`

<a id="setting.god.models.sets"></a>
### Ready sets
Preview changes to workspace models and alternatives.
- **Where** `#w/{project}/setup/models/sets` · workspace · member
- **Choices** balanced · best · saving
- **Effect** Saving replaces the Angel and sets ordered alternatives. Balanced and Best keep your Angel and alternatives.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `control.models.balanced`, `control.models.best`, `control.models.saving`, `setting.god.models.sets`

<a id="setting.god.models.voiceDelivery"></a>
### Voice delivery
Choose whether each model route gets audio, only a transcript, or audio without transcription.
- **Where** `#w/{project}/setup/models/voiceDelivery` · workspace · member
- **Choices** automatic · transcript · audio
- **Effect** Automatic follows existing hearing and transport rules. Transcript only keeps the recording in Ichor while sending words. Audio without transcription skips automatic transcription and keeps the recording for retry if the model cannot receive it.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `order.project:voiceDelivery`, `control.voiceDelivery.model`, `control.voiceDelivery.mode`, `setting.god.models.voiceDelivery`

<a id="setting.god.general.name"></a>
### Name
What this God is called everywhere.
- **Where** `#w/{project}/setup/general/name` · workspace · member
- **Choices** No fixed list
- **Effect** It shows in the menu, in messages and in notifications. The repository keeps its own name.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `order.project:name`, `setting.god.general.name`

<a id="setting.god.general.url"></a>
### Repository
The Git address where the work of this God goes.
- **Where** `#w/{project}/setup/general/url` · workspace · global owner
- **Choices** No fixed list
- **Effect** Change it only when the repository has moved. Quests that run now go on with the new address.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `order.project:url`, `setting.god.general.url`

<a id="setting.god.general.branch"></a>
### Main branch
Finished quests are added here, and new ones begin from it.
- **Where** `#w/{project}/setup/general/branch` · workspace · global owner
- **Choices** No fixed list
- **Effect** Nearly every repository calls it main.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `order.project:branch`, `setting.god.general.branch`

<a id="setting.god.live.push"></a>
### After the Angel approves
Choose whether God waits for your approval before publishing.
- **Where** `#w/{project}/setup/live/push` · workspace · global owner
- **Choices** ask · alone
- **Effect** Ask first sends you a message and waits for your answer. Automatic delivery publishes the quest as soon as it passes.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.project:push`, `setting.god.live.push`

<a id="setting.god.live.site"></a>
### Live version address
Enter an HTTPS address that reports the running commit to verify delivery.
- **Where** `#w/{project}/setup/live/site` · workspace · global owner
- **Choices** No fixed list
- **Effect** God checks this address until the new version is running. If you leave it empty, delivery ends when the change reaches the repository.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `order.project:live`, `setting.god.live.site`

<a id="setting.god.teach.words"></a>
### Your earlier words
What you wrote about models before. The God still reads it.
- **Where** `#w/{project}/setup/teach/words` · workspace · global owner
- **Choices** No fixed list
- **Effect** The model cards above count more when both talk about the same work. You can keep, edit or clear this text at any time.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.project:routing`, `setting.god.teach.words`

<a id="setting.god.archive.archive"></a>
### Archive this God
Nothing runs for it any more, and it leaves the menu.
- **Where** `#w/{project}/setup/archive/archive` · workspace · global owner
- **Choices** Archive · Bring back
- **Effect** Agents end the turn they are in. Nothing is deleted, and you can bring it back at any time in the settings of Ichor.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.project:archived`, `setting.god.archive.archive`

<a id="setting.god.general.repos"></a>
### Additional repositories
Other Git repositories this God and its quests can read and change.
- **Where** `#w/{project}/setup/general/repos` · workspace · global owner
- **Choices** No fixed list
- **Effect** Quests can branch, build, diff and land changes across every repository listed here.
- **Risk** consequential · **Reversibility** undo · **Policy eligible** no
- **Sources** `order.project:repos`, `setting.god.general.repos`

<a id="setting.ichor.archive.back"></a>
### In the archive
Read them, or bring them back to work.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/archive/back) · global · global owner
- **Choices** No fixed list
- **Effect** Nothing runs for them and nothing is deleted. When you bring one back, everything goes on where it stopped.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `control.archive.restore`, `setting.ichor.archive.back`

<a id="setting.god.general.logo"></a>
### Picture
How you find this God at a glance.
- **Where** `#w/{project}/setup/general/logo` · workspace · member
- **Choices** auto · file · own · none
- **Effect** Ichor looks for a logo in the repository. A choice of yours stays until you change it.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.logo`, `order.logo:pick`, `order.logo:file`, `order.logo:project`, `setting.god.general.logo`

<a id="order.project"></a>
### Add a workspace

- **Where** [Open Settings](https://ichor.mariogk.com/#settings/github/app) · global · global owner
- **Choices** No fixed list
- **Effect** Choose an accessible repository and branch. New workspaces default to main, approval before delivery and automatic model fallback.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.project`, `order.project:id`, `control.project.create`, `control.add.repos`, `control.add.look`, `control.add.new`

<a id="setting.ichor.github.app"></a>
### The Ichor app at GitHub
Lets Ichor read and write your repositories.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/github/app) · global · member
- **Choices** No fixed list
- **Effect** You choose at GitHub which repositories it may use, and can take it off at any time.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `control.github.state`, `setting.ichor.github.app`

<a id="setting.god.teach.cards"></a>
### Model rules
Which model to use for each kind of work, with your own examples.
- **Where** `#w/{project}/setup/teach/cards` · workspace · global owner
- **Choices** No fixed list
- **Effect** Up to 24 trusted cards. Clearing a workspace inherits global rules. Clearing global rules restores built-in examples.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.teach`, `order.teach:project`, `order.teach:rules`, `control.teach.workspace`, `setting.god.teach.cards`

<a id="setting.god.teach.try"></a>
### Try it
Test a made-up wish to see which model would take each part.
- **Where** `#w/{project}/setup/teach/try` · workspace · global owner
- **Choices** No fixed list
- **Effect** Try it asks a real Leader about a sample wish and saves the last trial. It consumes quota without starting a quest.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.teach.try`, `order.teach.try:project`, `order.teach.try:wish`, `setting.god.teach.try`

<a id="order.teach.allow.workspace"></a>
### Allow a Party model here

- **Where** `#w/{project}/setup/teach/cards` · workspace · global owner
- **Choices** No fixed list
- **Effect** Adds a missing Party alternative. If any affected list is full, nothing changes.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.teach.allow:workspace`, `order.teach.allow`, `order.teach.allow:project`, `order.teach.allow:model`

<a id="setting.ichor.teach.cards"></a>
### Model rules
Which model to use for each kind of work, with your own examples.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/teach/cards) · global · global owner
- **Choices** No fixed list
- **Effect** Up to 24 trusted cards. Clearing a workspace inherits global rules. Clearing global rules restores built-in examples.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `control.teach.global`, `setting.ichor.teach.cards`

<a id="setting.ichor.teach.try"></a>
### Try it
Test a made-up wish to see which model would take each part.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/teach/try) · global · global owner
- **Choices** No fixed list
- **Effect** Try it asks a real Leader about a sample wish and saves the last trial. It consumes quota without starting a quest.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `control.teach.try.global`, `setting.ichor.teach.try`

<a id="order.teach.allow.global"></a>
### Allow a Party model across active workspaces

- **Where** [Open Settings](https://ichor.mariogk.com/#settings/teach/cards) · global · global owner
- **Choices** No fixed list
- **Effect** Adds a missing Party alternative. If any affected list is full, nothing changes.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.teach.allow:global`

<a id="order.fresh.after"></a>
### Start fresh

- **Where** `#w/{project}/setup/memory/fresh` · workspace · global owner
- **Choices** No fixed list
- **Effect** Choose the conversation boundary and review any messages to drop or memory to forget. These choices require the owner.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.fresh:project`, `order.fresh:after`, `order.fresh:drop`, `order.fresh:forget`

<a id="control.quota"></a>
### Quota remaining

- **Where** `#quota` · global · member
- **Choices** No fixed list
- **Effect** Inspect aggregate limits and resets. An old reading cannot establish current capacity.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quota`

<a id="order.model.star"></a>
### Favorite models

- **Where** [Open Settings](https://ichor.mariogk.com/#settings/teach/cards) · global · global owner
- **Choices** Star · Unstar
- **Effect** Choose a model route and turn its star on or off for everyone. Role selections stay unchanged.
- **Risk** low · **Reversibility** undo · **Policy eligible** no
- **Sources** `order.model.star`, `order.model.star:model`, `order.model.star:on`

<a id="order.model.hear"></a>
### Check model hearing

- **Where** [Open Settings](https://ichor.mariogk.com/#settings/teach/cards) · global · global owner
- **Choices** No fixed list
- **Effect** Try again in model details on one or all eligible servers. This sends a hearing probe and can consume quota.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.model.hear`, `order.model.hear:server`, `order.model.hear:model`

## Check worker capacity or manage rentals

<a id="setting.god.servers.rule"></a>
### Where it may work
On all servers, or only on some.
- **Where** `#w/{project}/setup/servers/rule` · workspace · member
- **Choices** On any · Only on these · Not on these
- **Effect** Fewer servers mean that quests wait longer. Choose some when only they have what this project needs. Owned workers take new work first. Only listed workers can run under Only. Gods wait for beta-gods; Angels run on eligible owned workers or beta-gods.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.servers.rule`, `order.project:rule`, `control.workspace.placement`

<a id="setting.god.servers.servers"></a>
### These servers
The ones that the choice above means.
- **Where** `#w/{project}/setup/servers/servers` · workspace · member
- **Choices** No fixed list
- **Effect** Without any, no server is left for “Only on these”, and work waits. Owned workers take new work first. Only listed workers can run under Only. Gods wait for beta-gods; Angels run on eligible owned workers or beta-gods.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.servers.servers`, `order.project:servers`, `control.workspace.workers`

<a id="setting.ichor.servers.use"></a>
### Your servers
Switch one off, and it gets no new work.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/servers/use) · server · member
- **Choices** On · Off
- **Effect** What runs there is finished first. Use it before you restart a server. Owned workers take new work first. Only listed workers can run under Only. Gods wait for beta-gods; Angels run on eligible owned workers or beta-gods. Pausing a machine affects every workspace using it.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.servers.use`, `order.server`, `order.server:on`, `control.servers.toggle`

<a id="setting.ichor.servers.add"></a>
### Add a server
Another machine makes more quests possible at once.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/servers/add) · global · global owner
- **Choices** No fixed list
- **Effect** It needs T3 Code, and Ichor has to reach it by SSH. The SSH name is what you write after ssh, such as me@delta. Owned workers take new work first. Only listed workers can run under Only. Gods wait for beta-gods; Angels run on eligible owned workers or beta-gods.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.servers.add`, `control.servers.add`

<a id="setting.ichor.servers.remove"></a>
### Take a server out
Ichor forgets it. The machine itself stays as it is.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/servers/remove) · global · global owner
- **Choices** No fixed list
- **Effect** Work that runs there is not counted any more. You can add it again at any time. Owned workers take new work first. Only listed workers can run under Only. Gods wait for beta-gods; Angels run on eligible owned workers or beta-gods.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.servers.remove`, `control.servers.remove`

<a id="setting.ichor.rent.on"></a>
### Rent when yours are full
Ichor rents a machine by itself, so that work does not wait.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/on) · global · global owner
- **Choices** On · Off
- **Effect** It costs money by the hour, never more than your limits below. Off means that work waits until your own servers have room. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.on`, `order.rent`, `order.rent:on`, `control.servers.rent.on`

<a id="setting.ichor.rent.day_usd"></a>
### Most money in a day
For each God. Nothing more is rented for it when this is spent.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/day_usd) · global · global owner
- **Choices** No fixed list
- **Effect** Machines go to sleep when it is reached, and work goes on at your own servers. It begins anew each day. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.day_usd`, `order.rent:day_usd`

<a id="setting.ichor.rent.month_usd"></a>
### Most money in a month
For each God. The limit for all days of a month together.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/month_usd) · global · global owner
- **Choices** No fixed list
- **Effect** It counts beside the limit of a day. Whatever is reached first stops the renting. A God can have its own limits, in its own settings. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.month_usd`, `order.rent:month_usd`

<a id="setting.ichor.rent.type"></a>
### Kind of machine
Whether it shares its processors with strangers.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/type) · global · global owner
- **Choices** default · vm · performance
- **Effect** Shared is the cheapest and fine for writing. An own or a fast one compiles and tests sooner, and has more sizes. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.type`, `order.rent:type`

<a id="setting.ichor.rent.size"></a>
### Size
Bigger ones compile and test faster, and cost more.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/size) · global · global owner
- **Choices** 2 cores, 4 GB · 2 cores, 8 GB · 4 cores, 8 GB · 4 cores, 16 GB · 4 cores, 32 GB · 8 cores, 32 GB · 8 cores, 64 GB
- **Effect** Only sizes that Agent 37 really has. A machine of another size is ended at its next sleep, and a new one takes its place. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.size`, `order.rent:cpu`, `order.rent:memory_gb`

<a id="setting.ichor.rent.disk_gb"></a>
### Disk of each
Room for the repository and what is built from it.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/disk_gb) · global · global owner
- **Choices** No fixed list
- **Effect** It costs a little also while a machine sleeps. Counts for new machines. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.disk_gb`, `order.rent:disk_gb`

<a id="setting.ichor.rent.machines"></a>
### Machines now
What is rented at this moment, and what it does.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/machines) · global · global owner
- **Choices** No fixed list
- **Effect** Sleep after work lets current jobs finish. New work may wake the machine again. Wake now uses your existing limits. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.rent.machines`

<a id="setting.ichor.rent.all_day_usd"></a>
### All Gods together in a day
However many Gods rent, it is never more than this.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/all_day_usd) · global · global owner
- **Choices** No fixed list
- **Effect** Usual is as much as one God may spend. Raise it when several should rent on the same day. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.all_day_usd`, `order.rent:all_day_usd`

<a id="setting.ichor.rent.all_month_usd"></a>
### All Gods together in a month
The most that renting can cost you in a month.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/all_month_usd) · global · global owner
- **Choices** No fixed list
- **Effect** Usual is as much as one God may spend in a month. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.all_month_usd`, `order.rent:all_month_usd`

<a id="setting.ichor.rent.tools"></a>
### Tools on a machine
The same programs and versions as on your own servers.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/tools) · global · global owner
- **Choices** No fixed list
- **Effect** Ichor builds an image with all of them by itself, tests it on a real machine, and only then uses it. It holds no key: each machine gets its own short one at its start. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.rent.tools`

<a id="setting.ichor.rent.use"></a>
### What they are for
Choose whether writing agents can use these machines too.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/use) · global · global owner
- **Choices** both · tests · write
- **Effect** Adaptive scheduling can place writing agents on a compatible machine that is already awake. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.use`, `order.rent:use`

<a id="setting.ichor.rent.adaptive"></a>
### Adaptive scheduling
Use paid capacity first and prepare for upcoming tests.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/adaptive) · global · global owner
- **Choices** On · Off
- **Effect** When local servers are busy and two builders have tests ahead, one sleeping machine may wake early. Idle machines release memory to other workspaces without sharing their files. Quiet workspaces sleep after two minutes or sooner. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.adaptive`, `order.rent:adaptive`

<a id="setting.ichor.rent.wait_s"></a>
### Wait for your own servers
So long work waits before a machine is made for it.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/wait_s) · global · global owner
- **Choices** No fixed list
- **Effect** Making one takes about a minute, so waiting a little often saves the money. One that sleeps is woken after 20 seconds at the latest. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.wait_s`, `order.rent:wait_s`

<a id="setting.ichor.rent.idle_min"></a>
### Sleep when idle for
A sleeping machine costs only its disk.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/idle_min) · global · global owner
- **Choices** No fixed list
- **Effect** Waking takes up to two minutes, so very short times slow the work down. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.idle_min`, `order.rent:idle_min`

<a id="setting.ichor.rent.delete_days"></a>
### Delete after sleeping for
Then it costs nothing any more.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/delete_days) · global · global owner
- **Choices** No fixed list
- **Effect** What was worked on is saved before. The next work gets a new machine. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.delete_days`, `order.rent:delete_days`

<a id="setting.ichor.rent.stop"></a>
### Stop everything now
Ends all work on rented machines. Nothing is rented until you start it again.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/stop) · global · global owner
- **Choices** No fixed list
- **Effect** Asleep they keep their work and cost only their disk. Ended they cost nothing, and one whose work could not be saved stays asleep. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.rent.stop`, `order.rent.stop`, `control.servers.rent.stop`

<a id="setting.god.rent.on"></a>
### May use rented machines
Off means that this God works only on your own servers.
- **Where** `#w/{project}/setup/rent/on` · workspace · global owner
- **Choices** On · Off · Follow global settings
- **Effect** Renting itself is switched on for all Gods in their common settings. This only takes this God out of it. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.rent.on`, `order.rent.of`, `order.rent.of:on`

<a id="setting.god.rent.day_usd"></a>
### Most money in a day
Only what this God rents counts.
- **Where** `#w/{project}/setup/rent/day_usd` · workspace · global owner
- **Choices** Follow global settings
- **Effect** When it is reached, only this God waits. The others go on. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.rent.day_usd`, `order.rent.of:day_usd`

<a id="setting.god.rent.month_usd"></a>
### Most money in a month
All days of a month together.
- **Where** `#w/{project}/setup/rent/month_usd` · workspace · global owner
- **Choices** Follow global settings
- **Effect** Whatever is reached first, the day or the month, stops the renting for this God. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.rent.month_usd`, `order.rent.of:month_usd`

<a id="setting.god.rent.type"></a>
### Kind of machine
Whether it shares its processors with strangers.
- **Where** `#w/{project}/setup/rent/type` · workspace · global owner
- **Choices** default · vm · performance · Follow global settings
- **Effect** Shared is the cheapest and fine for writing. An own or a fast one compiles and tests sooner, and has more sizes. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.rent.type`, `order.rent.of:type`

<a id="setting.god.rent.size"></a>
### Size
Bigger ones compile and test faster, and cost more.
- **Where** `#w/{project}/setup/rent/size` · workspace · global owner
- **Choices** 2 cores, 4 GB · 2 cores, 8 GB · 4 cores, 8 GB · 4 cores, 16 GB · 4 cores, 32 GB · 8 cores, 32 GB · 8 cores, 64 GB · Follow global settings
- **Effect** Usual is the size for all Gods. A machine of another size is ended at its next sleep, and a new one takes its place. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.rent.size`, `order.rent.of:cpu`, `order.rent.of:memory_gb`

<a id="setting.god.rent.disk_gb"></a>
### Disk of each
Room for the repository and what is built from it.
- **Where** `#w/{project}/setup/rent/disk_gb` · workspace · global owner
- **Choices** Follow global settings
- **Effect** It costs a little also while a machine sleeps. Counts for new machines. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.rent.disk_gb`, `order.rent.of:disk_gb`

<a id="setting.god.rent.machines"></a>
### Its machines
They work for this God and for no other.
- **Where** `#w/{project}/setup/rent/machines` · workspace · global owner
- **Choices** No fixed list
- **Effect** Its code and its work lie on them, so they are never shared. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.god.rent.machines`

<a id="setting.god.rent.key"></a>
### Key of Agent 37
With its own key this God pays from its own wallet.
- **Where** `#w/{project}/setup/rent/key` · workspace · global owner
- **Choices** No fixed list
- **Effect** It is tried once when you enter it, and never shown again. Machines keep the key they were made with until they are ended. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.rent.key`

<a id="order.rent.always"></a>
### Rent alongside owned machines
Allow paid workers before owned capacity fills.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent) · global · global owner
- **Choices** On · Off
- **Effect** Using rentals immediately can increase spending. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.rent:always`

<a id="order.rent.of.use"></a>
### What they are for
Choose whether writing agents can use these machines too.
- **Where** `#w/{project}/setup/rent` · workspace · global owner
- **Choices** both · tests · write
- **Effect** Adaptive scheduling can place writing agents on a compatible machine that is already awake. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.rent.of:use`

<a id="order.rent.of.adaptive"></a>
### Adaptive scheduling
Use paid capacity first and prepare for upcoming tests.
- **Where** `#w/{project}/setup/rent` · workspace · global owner
- **Choices** On · Off
- **Effect** When local servers are busy and two builders have tests ahead, one sleeping machine may wake early. Idle machines release memory to other workspaces without sharing their files. Quiet workspaces sleep after two minutes or sooner. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.rent.of:adaptive`

<a id="order.rent.of.wait_s"></a>
### Wait for your own servers
So long work waits before a machine is made for it.
- **Where** `#w/{project}/setup/rent` · workspace · global owner
- **Choices** No fixed list
- **Effect** Making one takes about a minute, so waiting a little often saves the money. One that sleeps is woken after 20 seconds at the latest. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.rent.of:wait_s`

<a id="order.rent.of.idle_min"></a>
### Sleep when idle for
A sleeping machine costs only its disk.
- **Where** `#w/{project}/setup/rent` · workspace · global owner
- **Choices** No fixed list
- **Effect** Waking takes up to two minutes, so very short times slow the work down. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.rent.of:idle_min`

<a id="order.rent.of.delete_days"></a>
### Delete after sleeping for
Then it costs nothing any more.
- **Where** `#w/{project}/setup/rent` · workspace · global owner
- **Choices** No fixed list
- **Effect** What was worked on is saved before. The next work gets a new machine. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.rent.of:delete_days`

<a id="order.rent.of.always"></a>
### Rent alongside owned machines
Allow paid workers before owned capacity fills.
- **Where** `#w/{project}/setup/rent` · workspace · global owner
- **Choices** On · Off
- **Effect** Using rentals immediately can increase spending. Estimates only. Spending, key changes and machine operations require the owner's controls.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.rent.of:always`

<a id="control.fleet.capacity"></a>
### Worker capacity
Why is work waiting for a machine?
- **Where** `#servers` · server · member
- **Choices** No fixed list
- **Effect** Owned workers take new work first. Only listed workers can run under Only. Gods wait for beta-gods; Angels run on eligible owned workers or beta-gods.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.fleet.capacity`, `control.servers.machines`

<a id="order.agent.list"></a>
### Who joined
Inspect machine agent connections.
- **Where** `#servers` · server · global owner
- **Choices** No fixed list
- **Effect** A connected agent can be idle. Connection alone does not establish capacity.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.agent.list`, `control.servers.connections`

<a id="order.server.quiet"></a>
### Settle quiet threads
Set the number of quiet days on an owned server.
- **Where** `#schedules` · server · global owner
- **Choices** No fixed list
- **Effect** After 1 to 365 quiet days, eligible threads can be settled automatically.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.server.quiet`, `order.server.quiet:on`, `order.server.quiet:days`, `control.server.quiet.days`

<a id="order.agent.say"></a>
### Message a quest agent
Send a follow-up to a specific quest thread.
- **Where** `#w/{project}/quest/{quest}` · quest · global owner
- **Choices** No fixed list
- **Effect** A follow-up can change work in progress. Open the original thread to send it.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.agent.say`

<a id="order.rent.sleep"></a>
### Sleep after work
Drain an awake rental.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/rent/machines) · server · global owner
- **Choices** No fixed list
- **Effect** Active jobs finish first. Disk charges continue and new work can wake it again.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.rent.sleep`

## Manage people, files, memory, skills and routines

<a id="setting.god.people.people"></a>
### Who shares this God
Shared chat from the first message, quests, and roles for this God.
- **Where** `#w/{project}/setup/people/people` · workspace · member
- **Choices** No fixed list
- **Effect** Members share history and quests. Project Owners manage Members and approve releases here. Only the global owner can assign or change Owners.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.god.people.people`

<a id="setting.god.people.add"></a>
### Let somebody in
They sign in with TerraScale and this address.
- **Where** `#w/{project}/setup/people/add` · workspace · project Owner
- **Choices** No fixed list
- **Effect** Confirm the address and role in People. A verified account can join immediately. Only the global owner can invite an Owner.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.people.add`, `order.people.add`, `order.people.add:project`, `order.people.add:email`, `order.people.add:role`, `order.people.add:peopleRev`

<a id="order.people.unadd"></a>
### Cancel pending invitation

- **Where** `#w/{project}/setup/people/people` · workspace · project Owner
- **Choices** No fixed list
- **Effect** Refresh People first. Only the global owner can cancel an Owner invitation. Remove access instead if already joined.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.people.unadd`, `order.people.unadd:email`, `order.people.unadd:peopleRev`

<a id="order.people.remove"></a>
### Take out a workspace member

- **Where** `#w/{project}/setup/people/people` · workspace · project Owner
- **Choices** No fixed list
- **Effect** Revokes access and linked invitations. Project Owners cannot remove themselves, Owners or Members awaiting Owner access. Reinvite to restore access.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.people.remove`, `order.people.remove:user`, `order.people.remove:peopleRev`

<a id="order.people.role"></a>
### Promote or demote a project Owner

- **Where** `#w/{project}/setup/people/people` · workspace · global owner
- **Choices** Member · Owner
- **Effect** Confirm the current roster revision. Project Owners answer sensitive questions and approve releases here. The global owner is permanent.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.people.role`, `order.people.role:project`, `order.people.role:user`, `order.people.role:role`, `order.people.role:peopleRev`

<a id="order.people.inviteOwner"></a>
### Grant project ownership by invitation

- **Where** `#w/{project}/setup/people/people` · workspace · global owner
- **Choices** No fixed list
- **Effect** Only the global owner can upgrade a pending invitation or verified Member. Refresh People on a revision conflict.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.people.inviteOwner`, `order.people.inviteOwner:project`, `order.people.inviteOwner:email`, `order.people.inviteOwner:peopleRev`

<a id="setting.god.memory.known"></a>
### What it remembers
The newest first.
- **Where** `#w/{project}/setup/memory/known` · workspace · member
- **Choices** No fixed list
- **Effect** The God adds to it by itself. Forget what is wrong or no longer true.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.god.memory.known`

<a id="setting.god.memory.add"></a>
### Tell it something to remember
It keeps this for all quests from now on.
- **Where** `#w/{project}/setup/memory/add` · workspace · global owner
- **Choices** No fixed list
- **Effect** Owner facts become trusted instructions for future quests. Adding a 61st note evicts the oldest.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.god.memory.add`, `order.memory.add`, `order.memory.add:project`, `order.memory.add:text`

<a id="setting.god.memory.fresh"></a>
### Start fresh
A new conversation, when the God is stuck in an old thought.
- **Where** `#w/{project}/setup/memory/fresh` · workspace · global owner
- **Choices** No fixed list
- **Effect** Review pending messages and optional memory deletion before starting a new conversation. Earlier chat remains in history.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.god.memory.fresh`, `order.fresh`

<a id="order.memory.forget"></a>
### Forget a saved fact

- **Where** `#w/{project}/setup/memory/known` · workspace · global owner
- **Choices** No fixed list
- **Effect** Remove the selected note and revoke its trusted instruction in Memory. Re-enter a correct fact if needed.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.memory.forget`, `order.memory.forget:project`, `order.memory.forget:memory`

<a id="order.leader.forget"></a>
### Forget a Leader’s memory or skill

- **Where** `#w/{project}/leaders` · workspace · global owner
- **Choices** No fixed list
- **Effect** Review the Leader and selected fact or skill before removing learned context.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.leader.forget`, `order.leader.forget:id`, `order.leader.forget:memory`, `order.leader.forget:skill`

<a id="setting.ichor.folder.home"></a>
### Shared repository
Optional Git address for shared instructions, skills and plans.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/folder/home) · global · global owner
- **Choices** No fixed list
- **Effect** Clear the address to disconnect the shared library. Each God keeps its local files and history.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.folder.home`, `order.home`, `order.home:url`

<a id="order.home.local"></a>
### Open a God’s local files

- **Where** `#folder/local` · workspace · global owner
- **Choices** No fixed list
- **Effect** Browse private Git history or edit local instructions. A stale base requires reloading before saving.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.home.local`, `order.home.local:project`, `order.home.local:ask`, `order.home.local:op`, `order.home.local:path`, `order.home.local:commit`, `order.home.local:base`, `order.home.local:text`

<a id="order.home.list"></a>
### Browse shared library

- **Where** `#folder` · global · global owner
- **Choices** No fixed list
- **Effect** File names and folder structure stay in the owner’s library.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.home.list`, `order.home.list:ask`

<a id="order.home.read"></a>
### Compare shared file versions

- **Where** `#folder` · global · global owner
- **Choices** No fixed list
- **Effect** Review current and previous private file contents in the library.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.home.read`, `order.home.read:ask`, `order.home.read:path`, `order.home.read:version`, `order.home.read:withPrev`

<a id="order.home.history"></a>
### Inspect shared file history

- **Where** `#folder` · global · global owner
- **Choices** No fixed list
- **Effect** Open history to review private commits before restoring a version.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.home.history`, `order.home.history:ask`, `order.home.history:path`

<a id="order.home.save"></a>
### Edit shared instructions, skills or plans

- **Where** `#folder` · global · global owner
- **Choices** No fixed list
- **Effect** Review the base revision and reason. Saving or removing shared instructions can change trusted behavior across Gods.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.home.save`, `order.home.save:ask`, `order.home.save:ops`, `order.home.save:why`, `order.home.save:strict`, `order.home.save:id`

<a id="order.home.takeBack"></a>
### Take back a shared commit

- **Where** `#folder` · global · global owner
- **Choices** No fixed list
- **Effect** Review affected files in history. Reverting can revoke trusted instructions.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.home.takeBack`, `order.home.takeBack:ask`, `order.home.takeBack:version`

<a id="order.home.refresh"></a>
### Refresh shared library

- **Where** `#folder` · global · global owner
- **Choices** No fixed list
- **Effect** Sync with the configured remote and inspect queued writes in the library.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.home.refresh`, `order.home.refresh:ask`

<a id="setting.ichor.skills.library"></a>
### Skills library
Open Skills to review proposals, compare worker copies and manage MCP links.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/skills/library) · global · global owner
- **Choices** No fixed list
- **Effect** Proposed skills wait for your approval before spreading to workers. Worker copies show which servers match, and MCP links connect tools.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.skills.library`

<a id="order.skills.list"></a>
### Review skills

- **Where** `#skills` · global · global owner
- **Choices** No fixed list
- **Effect** Inspect private library and server copies in Skills.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.skills.list`

<a id="order.skills.gateway"></a>
### Check the T3 MCP gateway

- **Where** `#skills` · global · global owner
- **Choices** No fixed list
- **Effect** Open Skills to check project and model access on online workers without waking others. Results stay in the Skills view.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.skills.gateway`

<a id="order.skills.look"></a>
### Check servers for skills

- **Where** `#skills` · global · global owner
- **Choices** No fixed list
- **Effect** Refreshes the inventory from connected servers. Review differences before selecting a copy.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.skills.look`

<a id="order.skills.text"></a>
### Compare skill instructions

- **Where** `#skills` · global · global owner
- **Choices** No fixed list
- **Effect** Review proposed and previously accepted files privately before trusting a change.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.skills.text`, `order.skills.text:name`

<a id="order.skills.draft"></a>
### Make a skill from a delivered quest

- **Where** `#w/{project}/quest/{quest}` · quest · global owner
- **Choices** No fixed list
- **Effect** Save edits privately. Only Accept and share publishes the reviewed revision to workers.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.skills.draft`, `order.skills.draft:action`, `order.skills.draft:source`, `order.skills.draft:revision`, `order.skills.draft:name`, `order.skills.draft:text`, `control.quest.makeSkill`

<a id="order.skills.accept"></a>
### Accept a reviewed skill

- **Where** `#skills` · global · global owner
- **Choices** No fixed list
- **Effect** Accept only the reviewed hash. Refresh and compare again if the skill changed.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.skills.accept`, `order.skills.accept:name`, `order.skills.accept:hash`

<a id="order.skills.take"></a>
### Take a server’s copy of a skill

- **Where** `#skills` · global · global owner
- **Choices** No fixed list
- **Effect** Check the server and exact hash before copying instructions into the shared library.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.skills.take`, `order.skills.take:name`, `order.skills.take:server`, `order.skills.take:hash`

<a id="setting.ichor.schedules.schedules"></a>
### Schedules
Routines and care live together on the Schedules page.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/schedules/schedules) · global · global owner
- **Choices** No fixed list
- **Effect** Tightening memory, learning, clearing away threads and your own recurring wishes are all set, run and taken back on Schedules.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.schedules.schedules`

<a id="setting.god.routines.schedules"></a>
### Schedules
Routines and care live together on the Schedules page.
- **Where** `#w/{project}/setup/routines/schedules` · workspace · member
- **Choices** No fixed list
- **Effect** Tightening memory, learning, clearing away threads and your own recurring wishes are all set, run and taken back on Schedules.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.god.routines.schedules`

<a id="setting.god.routines.night"></a>
### Care at night
Ichor tidies the memory and improves the skills by itself.
- **Where** `#w/{project}/setup/routines/night` · workspace · global owner
- **Choices** On · Off
- **Effect** It happens at the times on Schedules when there is something to do, and uses a little of your quota. Off, it runs only when you press Run now there.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.god.routines.night`, `order.project:care`

<a id="order.schedule"></a>
### Configure memory, learning or thread cleanup

- **Where** `#schedules` · global · global owner
- **Choices** Enable selected ID · Pause selected ID · Use ordinary default where a model applies
- **Effect** Choose memory, learn or threads by ID. Days, time, time zone and model apply across workspaces. Thread cleanup has no model. Missing built-ins start paused.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.schedule`, `order.schedule:id`, `order.schedule:on`, `order.schedule:when`, `order.schedule:tz`, `order.schedule:model`, `control.schedule.model`, `control.schedule.when`, `control.schedule.tz`, `control.schedule.on`

<a id="order.habit"></a>
### Edit a recurring wish schedule

- **Where** `#schedules` · workspace · global owner
- **Choices** Enable selected ID · Pause selected ID · Use ordinary default where a model applies
- **Effect** Select a routine by ID to change its switch, days, time, time zone or model. Its cleanup restriction survives edits. Clearing the model restores ordinary routing.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.habit`, `order.habit:id`, `order.habit:project`, `order.habit:text`, `order.habit:on`, `order.habit:when`, `order.habit:tz`, `order.habit:model`, `order.habit:tidyOnly`, `control.habit.model`, `control.habit.when`, `control.habit.tz`, `control.habit.on`

<a id="order.habit.gone"></a>
### Delete recurring wish

- **Where** `#schedules` · workspace · global owner
- **Choices** No fixed list
- **Effect** Deletion removes the routine. Pause it instead to keep its schedule and wish.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.habit.gone`, `order.habit.gone:id`

<a id="order.schedule.run"></a>
### Run now

- **Where** `#schedules` · global · global owner
- **Choices** No fixed list
- **Effect** A manual run can use quota or settle threads even while the schedule stays paused. Check recent runs first.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.schedule.run`, `order.schedule.run:id`, `order.schedule.run:project`

<a id="order.routine.undo"></a>
### Take back routine changes

- **Where** `#schedules` · global · global owner
- **Choices** No fixed list
- **Effect** Review the recorded run. Settled threads can be restored, removed work folders cannot. Retry incomplete restoration from Schedules.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.routine.undo`, `order.routine.undo:id`

<a id="order.suggestion"></a>
### Review a care proposal

- **Where** `#schedules` · workspace · global owner
- **Choices** No fixed list
- **Effect** Accept or decline in the proposal card. Acceptance can change rules, models, servers or skills, or send a wish.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.suggestion`, `order.suggestion:id`, `order.suggestion:what`

<a id="order.todo"></a>
### Private priorities and to-do reminders

- **Where** `#w/{project}/todo` · workspace · global owner
- **Choices** No fixed list
- **Effect** Review open requests and reminders. Ask the God in private chat to make changes.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.todo`

## Manage standing policies

<a id="control.policy.inspect"></a>
### Inspect standing policies
See saved terms, evidence, limits and private history.
- **Where** `#w/{project}/setup/routines/policies` · workspace · global owner
- **Access** Only the global owner can manage [standing policies](automation.md#standing-policies) in private workspace Settings.
- **Choices** Inspect standing policies
- **Effect** Inspection grants no authority.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.policy.inspect`, `setting.god.routines.policies`

<a id="control.policy.draft"></a>
### Draft a standing policy
You or your God in private chat can propose exact workspace terms.
- **Where** `#w/{project}/setup/routines/policies` · workspace · global owner
- **Choices** Draft a standing policy
- **Effect** A draft stays inactive until you review and authorize it in Settings.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.policy.draft`

<a id="control.policy.edit"></a>
### Edit a standing policy
Only you can replace the terms in Settings.
- **Where** `#w/{project}/setup/routines/policies` · workspace · global owner
- **Choices** Edit a standing policy
- **Effect** Editing ends authority and requires a new review.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.policy.edit`

<a id="control.policy.review"></a>
### Review a standing policy
Check the exact conditions, actions, budget, cooldown and duration in Settings.
- **Where** `#w/{project}/setup/routines/policies` · workspace · global owner
- **Choices** Review a standing policy
- **Effect** Review alone enables nothing.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.policy.review`

<a id="control.policy.authorize"></a>
### Authorize a standing policy
Only you can authorize the reviewed revision in Settings.
- **Where** `#w/{project}/setup/routines/policies` · workspace · global owner
- **Choices** Authorize a standing policy
- **Effect** Eligible changes can run without another prompt until stopped or expired.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.policy.authorize`

<a id="control.policy.pause"></a>
### Pause a standing policy
Only you can pause the policy in Settings.
- **Where** `#w/{project}/setup/routines/policies` · workspace · global owner
- **Choices** Pause a standing policy
- **Effect** Authority ends immediately. Previous changes remain.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.policy.pause`

<a id="control.policy.revoke"></a>
### Revoke a standing policy
Only you can revoke the policy in Settings.
- **Where** `#w/{project}/setup/routines/policies` · workspace · global owner
- **Choices** Revoke a standing policy
- **Effect** Revocation ends authority permanently and preserves history.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.policy.revoke`

<a id="control.policy.undo"></a>
### Undo a policy change
Only you can request reversal of a recorded change in Settings.
- **Where** `#w/{project}/setup/routines/policies` · workspace · global owner
- **Choices** Undo a policy change
- **Effect** A newer change blocks reversal. Confirm when asked.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.policy.undo`

## Adjust personal and device preferences

<a id="setting.ichor.you.enter"></a>
### Enter
What this key does while you write.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/you/enter) · device · only you
- **Choices** send · line
- **Effect** With Ctrl or Cmd it always sends. On a phone, a new line is handy for longer wishes: the arrow sends. Only this browser profile. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.you.enter`

<a id="setting.ichor.you.godCaptionStyle"></a>
### God chat quest updates
How quest updates appear in workspace God chat on all your devices.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/you/godCaptionStyle) · personal · only you
- **Choices** Fold into header · Side flag
- **Effect** Applies to your signed-in account across sessions and devices. Strength of effects None keeps them hidden without changing this choice. Fold into header is the default. Change this in Your account.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.you.godCaptionStyle`, `order.god.captionStyle`

<a id="setting.ichor.you.account"></a>
### Signed in as
Who you are in Ichor.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/you/account) · personal · only you
- **Choices** No fixed list
- **Effect** Your name and address come from TerraScale, where you sign in. Others in your Gods see your name.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.you.account`

<a id="setting.ichor.you.out"></a>
### Sign out
Ends your visit on all your devices.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/you/out) · personal · only you
- **Choices** No fixed list
- **Effect** You need to sign in again afterwards. Quests go on without you. Use the signed-in account form to end all sessions.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.you.out`

<a id="setting.ichor.you.data"></a>
### Download your data
One file with everything that Ichor keeps for you.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/you/data) · personal · only you
- **Choices** No fixed list
- **Effect** The owner gets all of it, a member their own words. Pictures and recordings are listed in it, but are not inside. Download the private archive directly in your browser.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.you.data`

<a id="setting.ichor.notifications.on"></a>
### Notify this device when Ichor is closed
A short message reaches you when something waits for you.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/notifications/on) · device · only you
- **Choices** No fixed list
- **Effect** Your phone or browser asks once whether it may. Each device has its own choice. Browser permission and a matching subscription are required.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.notifications.on`

<a id="setting.ichor.notifications.needs"></a>
### When something needs me
Such as a question, or a quest that waits for your yes.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/notifications/needs) · device · only you
- **Choices** On · Off
- **Effect** Without it, work may stand still until you look by yourself. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.notifications.needs`

<a id="setting.ichor.notifications.live"></a>
### When something is live
Tells you each time a quest is done.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/notifications/live) · device · only you
- **Choices** On · Off
- **Effect** On a busy day that can be many. Members receive delivery alerts for their own wishes. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.notifications.live`

<a id="setting.ichor.notifications.called"></a>
### When somebody answers me or calls me by name
In a chat that you share with others.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/notifications/called) · device · only you
- **Choices** On · Off
- **Effect** Everything else that others write stays silent. Shown to non-owners with notifications enabled. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.notifications.called`

<a id="setting.ichor.notifications.quiet"></a>
### Quiet hours
Nothing disturbs you in this time.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/notifications/quiet) · device · only you
- **Choices** On · Off
- **Effect** What comes meanwhile is kept and told once at the end. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.notifications.quiet`

<a id="setting.ichor.notifications.from"></a>
### From
The quiet begins.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/notifications/from) · device · only you
- **Choices** No fixed list
- **Effect** In the time zone of this device. Use HH:MM. Applies only during enabled quiet hours. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.notifications.from`

<a id="setting.ichor.notifications.to"></a>
### To
The quiet ends, and you get what you missed.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/notifications/to) · device · only you
- **Choices** No fixed list
- **Effect** In the time zone of this device. Use HH:MM. Applies only during enabled quiet hours. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.notifications.to`

<a id="setting.ichor.notifications.test"></a>
### Send a test
Shows whether a message really arrives here.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/notifications/test) · device · only you
- **Choices** No fixed list
- **Effect** It comes within some seconds. If it does not, look into the settings of your phone or browser. Send a real test only from the subscribed browser.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.notifications.test`

<a id="setting.ichor.look.read"></a>
### Size of what you read
Messages, plans and results in larger letters.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/look/read) · device · only you
- **Choices** usual · large · largest
- **Effect** Buttons and lists stay as they are, so that everything still fits. Only this browser profile. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.look.read`

<a id="setting.ichor.look.strength"></a>
### Strength of effects
How much moves and lights up when something happens.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/look/strength) · device · only you
- **Choices** none · calm · strong · wild
- **Effect** Effects show that a part is done or a quest went live. None keeps everything still and hides nothing. Reduced motion may suppress animation in this browser. Only this browser profile. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.look.strength`

<a id="setting.ichor.look.sound"></a>
### Sounds
Plays a short sound when something happens.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/look/sound) · device · only you
- **Choices** On · Off
- **Effect** Such as when a quest is taken, passed or live. It plays only while Ichor is open. A visible page, a gesture and positive loudness are needed for playback. Only this browser profile. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.look.sound`, `control.effects.sound`

<a id="setting.ichor.look.volume"></a>
### Loudness
How loud the sounds are here.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/look/volume) · device · only you
- **Choices** No fixed list
- **Effect** It counts on top of the loudness of your device. Let go to hear it. Choose a whole number from 0 to 100 in this browser. Only this browser profile. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `setting.ichor.look.volume`

<a id="setting.ichor.look.all"></a>
### All effects
Play each one, and see how often you really met it today.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/look/all) · device · only you
- **Choices** No fixed list
- **Effect** Each shows what it tells and where you meet it. Nothing happens to a real quest. Play the samples locally on the Effects page. Only this browser profile.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.look.all`

<a id="control.effects.anyway"></a>
### Show effects anyway
Override reduced motion in this browser.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/look/motion) · device · only you
- **Choices** On · Off
- **Effect** Turn off to follow your device again. Only this browser profile. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `control.effects.anyway`

<a id="control.voice.speed"></a>
### Voice message playback speed
Choose 1×, 1.5× or 2× on a voice message.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/look) · device · only you
- **Choices** 1 · 1.5 · 2
- **Effect** The player remembers the speed for this browser. Only this browser profile. Requires verified acknowledgement from the originating device.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `control.voice.speed`

<a id="setting.ichor.voice.words"></a>
### Words I use
Names and words that Ichor should spell right, and what it hears instead.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/voice/words) · global · global owner
- **Choices** No fixed list
- **Effect** The names of your Gods, Leaders, servers and open quests are known already. When you correct a dictated word by hand, Ichor offers once to remember it here. Review spellings and corrections privately in Voice before editing the shared dictionary.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.voice.words`, `order.word`, `order.word.add`, `control.dictation.remember`

<a id="setting.ichor.about.version"></a>
### What is new
The last versions of Ichor, the newest first.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/about/version) · global · all
- **Choices** No fixed list
- **Effect** Ichor renews itself. An open page loads a new version by itself when you are not writing.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.about.version`

<a id="setting.ichor.about.data"></a>
### Where your data is
All of it is kept in one place, and is there on each of your devices.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/about/data) · global · all
- **Choices** No fixed list
- **Effect** When the store does not answer, changes are kept on the server and sent later.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.about.data`

<a id="setting.ichor.about.keys"></a>
### Keys
What Ichor can reach. A key itself is never shown.
- **Where** [Open Settings](https://ichor.mariogk.com/#settings/about/keys) · global · global owner
- **Choices** No fixed list
- **Effect** There means that it is set, not that it was tried. You put a key into the folder of secrets on the server and start Ichor again. Check presence in About. Secret values stay on the server.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `setting.ichor.about.keys`

<a id="order.inbox.priority"></a>
### Project priorities
Rank this project in your private Inbox across devices.
- **Where** `#inbox` · personal · global owner
- **Choices** Normal · High · Highest
- **Effect** Normal removes the saved rank. Scheduling is unchanged.
- **Risk** low · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.inbox.priority`, `control.inbox.priority`

## Navigate, chat or move a quest forward

<a id="move.go"></a>
### Approve plan

- **Where** `#w/:workspace/quest/:quest` · quest · own quests
- **Choices** No fixed list
- **Effect** Go starts the reviewed plan. The Angel still checks the result.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `move.go`

<a id="move.change"></a>
### Request plan changes

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Send the Leader revisions before work starts.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `move.change`

<a id="move.stop"></a>
### Stop quest

- **Where** `#w/:workspace/quest/:quest` · quest · own quests
- **Choices** No fixed list
- **Effect** Close questions and end work. Stopping a live check leaves published code in place.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `move.stop`

<a id="move.push"></a>
### Approve release

- **Where** `#w/:workspace/quest/:quest` · quest · project Owner
- **Choices** No fixed list
- **Effect** Update repository or go live with the reviewed version under the workspace release rules.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `move.push`

<a id="move.pause"></a>
### Pause quest

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** Pause quest
- **Effect** Keep the current stage so work can resume there.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `move.pause`

<a id="move.resume"></a>
### Resume quest

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** Resume quest
- **Effect** Return to the saved stage and wake waiting workers.
- **Risk** consequential · **Reversibility** manual · **Policy eligible** no
- **Sources** `move.resume`

<a id="move.again"></a>
### Try again

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** Try again
- **Effect** Retry stalled work or reopen a stopped quest. Taken-back work needs repair instructions.
- **Risk** consequential · **Reversibility** none · **Policy eligible** no
- **Sources** `move.again`

<a id="move.anyway"></a>
### Start anyway

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** Start anyway
- **Effect** Skip an ordinary queue wait. Required plan and split dependencies still apply.
- **Risk** consequential · **Reversibility** none · **Policy eligible** no
- **Sources** `move.anyway`

<a id="move.first"></a>
### This one first

- **Where** `#w/:workspace/quest/:quest` · quest · project Owner
- **Choices** This one first
- **Effect** A project Owner changes only this workspace’s priority. The global owner can prioritize dependencies across the queue.
- **Risk** consequential · **Reversibility** none · **Policy eligible** no
- **Sources** `move.first`

<a id="move.model"></a>
### Choose fallback model

- **Where** `#w/:workspace/quest/:quest` · quest · own quests
- **Choices** No fixed list
- **Effect** Resolve a model wait with an allowed replacement. Angel availability is checked separately.
- **Risk** consequential · **Reversibility** none · **Policy eligible** no
- **Sources** `move.model`

<a id="move.say"></a>
### Refine quest

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Add instructions to this quest or send them through its God.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `move.say`, `order.quest`

<a id="move.join"></a>
### Join quests

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Move this wish into another open quest in the same workspace and stop the original.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `move.join`

<a id="move.later"></a>
### Make a follow-up quest

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** Make a follow-up quest
- **Effect** Collect outstanding optional Angel findings into a new quest.
- **Risk** consequential · **Reversibility** none · **Policy eligible** no
- **Sources** `move.later`

<a id="move.make"></a>
### Use report suggestion

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Add an unused recommendation to matching work or create a quest.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `move.make`

<a id="move.back"></a>
### Take it back

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Check whether this delivered commit can be removed safely before deciding.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `move.back`

<a id="order.quest.retryPreview"></a>
### Preview Try again

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Access** Workspace members can [preview a retry](recovery.md#preview-try-again) on a stuck quest. For a stopped quest, only the global owner or requester can retry. Confirmation in Ichor belongs to the viewer and the exact quest and task state they reviewed.
- **Choices** No fixed list
- **Effect** Review what the quest will keep and recheck. Opening this preview does not restart work.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.quest.retryPreview`, `control.quest.retry.reload`, `control.quest.retry.expand`

<a id="order.quest.watch"></a>
### Watch or unwatch a quest

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Watch a quest to receive milestone alerts, even when someone else requested it. Alerts stop when you unwatch or lose access.
- **Risk** protected · **Reversibility** manual · **Policy eligible** no
- **Sources** `order.quest.watch`

<a id="order.quest.deadline"></a>
### Set or clear a quest deadline

- **Where** `#w/{project}/quest/{quest}` · quest · global owner
- **Access** Only the global owner can see or change the [deadline](access.md#quest-deadline-privacy). After a conflict, [compare the saved deadline with your draft](recovery.md#recover-a-deadline-edit).
- **Choices** No fixed list
- **Effect** Only the global owner can save a future minute and time zone or clear the deadline at its current revision. This does not reschedule work.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.quest.deadline`

<a id="control.quest.reject"></a>
### Reject quest

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Confirm rejection of an unpushed wish and close its open questions.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.reject`

<a id="control.quest.help"></a>
### Answer recovery question

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Reply to the exact current wake and question before resuming work.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.help`

<a id="control.quest.help.retry"></a>
### Retry without a reply

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Restart the stuck quest only while this recovery question is current.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.help.retry`

<a id="control.quest.back.broken"></a>
### Roll back a broken release

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Request rollback of all broken quests sharing this version.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.back.broken`

<a id="control.quest.back.cancel"></a>
### Cancel take-back

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Leave the release in place and dismiss the safety check.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.back.cancel`

<a id="control.quest.back.confirm"></a>
### Confirm take-back

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Recheck the reviewed impact before removing this version.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.back.confirm`

<a id="control.quest.back.quest"></a>
### Separate bundled changes

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Request a new quest when a shared release cannot be removed safely.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.back.quest`

<a id="control.quest.back.repair"></a>
### Bring back with repairs

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Supply repair instructions before reintroducing removed work.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.back.repair`

<a id="control.chat.quest"></a>
### Chat about this quest

- **Where** `#w/:workspace/quest/:quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Send a direct message about the selected quest to its God.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `control.chat.quest`

<a id="order.answer"></a>
### Answer a question

- **Where** `#w/:workspace/quest/:quest` · quest · project Owner
- **Choices** No fixed list
- **Effect** Submit all parts of one current open request to the waiting agent.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.answer`

<a id="order.say"></a>
### Send a wish

- **Where** `#w/:workspace/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Post text, files, replies or citations to the workspace God. This can start work immediately.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.say`

<a id="order.older"></a>
### Load older messages

- **Where** `#w/:workspace/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Read earlier visible messages in this conversation.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.older`

<a id="order.quests.older"></a>
### Load older quests

- **Where** `#w/:workspace/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Load earlier finished quests and their tasks on demand.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.quests.older`

<a id="order.search"></a>
### Search Ichor

- **Where** `#` · global · all
- **Choices** No fixed list
- **Effect** Find visible messages, quests and notes by text. Filter quests by requester, state, local dates or screenshots. Remove filters, reset the query or switch between filters and literal words.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.search`, `control.search.requester`, `control.search.state`, `control.search.dates`, `control.search.screenshots`, `control.search.literal`, `control.search.filters`, `control.search.remove`, `control.search.reset`

<a id="control.search.decision"></a>
### Open a decision result

- **Where** `#` · global · all
- **Choices** No fixed list
- **Effect** Open the visible task, quest or conversation linked to a decision in search.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.search.decision`

<a id="control.search.source"></a>
### Open a decision’s source conversation

- **Where** `#` · global · all
- **Choices** No fixed list
- **Effect** Follow a decision search result to its original conversation when that link is still available.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.search.source`

<a id="order.note.retry"></a>
### Retry failed note

- **Where** `#w/:workspace/chat` · workspace · project Owner
- **Choices** No fixed list
- **Effect** Retry a failed direct message in place, preserving its author and completed work.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.note.retry`

<a id="order.tavern"></a>
### Post a History note

- **Where** `#w/:workspace/history/notes` · workspace · member
- **Choices** No fixed list
- **Effect** Share a note of up to 2,000 characters in this workspace.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.tavern`

<a id="order.leader.name"></a>
### Rename Leader

- **Where** `#w/:workspace/leaders` · workspace · member
- **Choices** No fixed list
- **Effect** Edit the displayed name.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.leader:name`, `order.leader`

<a id="order.leader.field"></a>
### Change Leader specialty

- **Where** `#w/:workspace/leaders` · workspace · member
- **Choices** No fixed list
- **Effect** Set the field used to group this Leader.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.leader:field`

<a id="order.leader.avatar"></a>
### Choose Leader face

- **Where** `#w/:workspace/leaders` · workspace · member
- **Choices** No fixed list
- **Effect** Choose a supported avatar.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.leader:avatar`

<a id="order.leader.archive"></a>
### Archive Leader

- **Where** `#w/:workspace/leaders` · workspace · global owner
- **Choices** No fixed list
- **Effect** Remove from active Leaders.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.leader:archive`

<a id="order.leader.restore"></a>
### Restore Leader

- **Where** `#w/:workspace/leaders` · workspace · global owner
- **Choices** No fixed list
- **Effect** Return to active Leaders.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.leader:restore`

<a id="order.brainstorm.resume"></a>
### Continue your plan

- **Where** `#` · personal · member
- **Choices** No fixed list
- **Effect** Open your latest unanswered plan in All Gods. If the shortcut is missing, check Saved plans. Opening a plan never starts quests.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.brainstorm:resume`, `control.plan.resume`

<a id="order.brainstorm.template"></a>
### Use a quest as a template

- **Where** `#w/{project}/quest/{quest}` · personal · member
- **Choices** No fixed list
- **Effect** Copy an eligible delivered quest’s shared brief and checks into a private Plan first draft. Opening it never starts work.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.brainstorm:template`, `control.plan.template`

<a id="order.brainstorm.list"></a>
### Saved plans

- **Where** `#w/{project}/chat` · personal · member
- **Choices** No fixed list
- **Effect** List only your private drafts in workspaces you can still access.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.brainstorm:list`

<a id="order.brainstorm.get"></a>
### Resume saved wish

- **Where** `#w/{project}/chat` · personal · member
- **Choices** No fixed list
- **Effect** Refresh your draft and review current delivery progress.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `order.brainstorm:get`

<a id="order.brainstorm.send"></a>
### Plan first

- **Where** `#w/{project}/chat` · personal · member
- **Choices** No fixed list
- **Effect** Brainstorm privately or update a plan. Even a reply saying start cannot launch work.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.brainstorm:send`, `order.brainstorm`

<a id="order.brainstorm.retry"></a>
### Retry planning

- **Where** `#w/{project}/chat` · personal · member
- **Choices** No fixed list
- **Effect** Retry an interrupted private turn without starting a quest.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.brainstorm:retry`

<a id="order.brainstorm.reviewed"></a>
### Acknowledge a plan review

- **Where** `#w/{project}/chat` · personal · member
- **Access** Only the draft author can record a [Plan first comparison](planning.md#compare-reviews-before-start). The review stays out of shared chat.
- **Choices** No fixed list
- **Effect** Record the author’s viewed revision privately for the next comparison. Retry saving review in Plan first. Only Start launches quests.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.brainstorm:reviewed`

<a id="order.brainstorm.start"></a>
### Start reviewed plan

- **Where** `#w/{project}/chat` · personal · member
- **Choices** No fixed list
- **Effect** Only the author can launch reviewed briefs after scope, version and evidence checks.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.brainstorm:start`

<a id="order.news"></a>
### Got it

- **Where** `#` · personal · member
- **Choices** No fixed list
- **Effect** Dismiss updates through the newest displayed delivery.
- **Risk** protected · **Reversibility** none · **Policy eligible** no
- **Sources** `order.news`

<a id="control.nav.home"></a>
### All Gods

- **Where** `#` · global · all
- **Choices** No fixed list
- **Effect** Choose an accessible workspace.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.home`

<a id="control.nav.menu"></a>
### Open menu

- **Where** `#menu` · global · all
- **Choices** No fixed list
- **Effect** Show the pages available to this account.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.menu`

<a id="control.nav.workspace"></a>
### Open workspace

- **Where** `#w/:workspace` · workspace · member
- **Choices** No fixed list
- **Effect** Open the selected God’s default conversation.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.workspace`

<a id="control.nav.chat"></a>
### God chat

- **Where** `#w/:workspace/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Return to the workspace conversation.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.chat`

<a id="control.nav.board"></a>
### Quest board

- **Where** `#w/:workspace/board` · workspace · member
- **Choices** No fixed list
- **Effect** Browse active work and priorities.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.board`

<a id="control.nav.todo"></a>
### To-do list

- **Where** `#w/:workspace/todo` · workspace · global owner
- **Choices** No fixed list
- **Effect** Inspect private follow-ups.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.todo`

<a id="control.nav.leaders"></a>
### Heroes

- **Where** `#w/:workspace/leaders` · workspace · member
- **Choices** No fixed list
- **Effect** Find Leaders by field.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.leaders`

<a id="control.nav.trophies"></a>
### Trophies

- **Where** `#w/:workspace/trophies` · workspace · member
- **Choices** No fixed list
- **Effect** Inspect workspace achievements.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.trophies`

<a id="control.nav.history"></a>
### History

- **Where** `#w/:workspace/history` · workspace · member
- **Choices** No fixed list
- **Effect** Find completed and stopped work and workspace notes.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.history`

<a id="control.nav.quest"></a>
### Open quest

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Read the wish, progress, next step and delivery estimate.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.quest`

<a id="control.nav.agents"></a>
### Agents overview

- **Where** `#menu/agents` · global · global owner
- **Choices** No fixed list
- **Effect** Filter agent activity by workspace, model, role, server and status.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.agents`

<a id="control.nav.agent"></a>
### Agent thread

- **Where** `#w/:workspace/quest/:quest/agent/:thread` · quest · global owner
- **Choices** No fixed list
- **Effect** Inspect a specific worker conversation.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.agent`

<a id="control.nav.god"></a>
### God turn

- **Where** `#w/:workspace/god/:turn` · workspace · global owner
- **Choices** No fixed list
- **Effect** Read the selected God thread.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.god`

<a id="control.nav.inbox"></a>
### Inbox

- **Where** `#inbox` · global · project Owner
- **Choices** No fixed list
- **Effect** Review questions and decisions within your authority.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.nav.inbox`

<a id="control.inbox.entry"></a>
### Open alert

- **Where** `#inbox/:entry` · global · project Owner
- **Choices** No fixed list
- **Effect** Check whether the original request still needs an answer.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.inbox.entry`

<a id="control.inbox.questions"></a>
### Filter questions

- **Where** `#inbox` · global · project Owner
- **Choices** No fixed list
- **Effect** Show pending requests for an answer.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.inbox.questions`

<a id="control.inbox.decisions"></a>
### Filter decisions

- **Where** `#inbox` · global · project Owner
- **Choices** No fixed list
- **Effect** Show pending approvals and recovery decisions.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.inbox.decisions`

<a id="control.inbox.impact"></a>
### What this answer unblocks

- **Where** `#inbox` · global · project Owner
- **Choices** No fixed list
- **Effect** Expand the affected quests and open an accessible quest before answering.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.inbox.impact`

<a id="control.inbox.more"></a>
### Show all

- **Where** `#inbox` · global · project Owner
- **Choices** No fixed list
- **Effect** Expand the remaining visible requests.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.inbox.more`

<a id="control.chat.next"></a>
### Next decision

- **Where** `#w/:workspace/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Jump to a request needing attention.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.chat.next`

<a id="control.chat.fold"></a>
### Expand or collapse a reply

- **Where** `#w/{project}/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Read the full message or return to its compact preview.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.chat.fold`

<a id="control.chat.unread"></a>
### Jump to first unread

- **Where** `#w/{project}/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Tap the unread count to find the first unseen entry. Jumping leaves skipped entries unread.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.chat.unread`

<a id="control.chat.retryUnread"></a>
### Retry unread

- **Where** `#w/{project}/chat` · workspace · member
- **Choices** No fixed list
- **Effect** After reconnecting, retry loading earlier unread messages without losing your draft or reply target.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.chat.retryUnread`

<a id="control.chat.latest"></a>
### Latest messages

- **Where** `#w/:workspace/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Choose “To the end” to acknowledge the remaining backlog and follow live replies.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.chat.latest`

<a id="control.chat.replyTarget"></a>
### Original message

- **Where** `#w/:workspace/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Follow a reply to its visible source.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.chat.replyTarget`

<a id="control.chat.citation"></a>
### Open citation

- **Where** `#w/:workspace/chat` · workspace · member
- **Choices** No fixed list
- **Effect** Inspect the referenced message or quest evidence.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.chat.citation`

<a id="control.plan.sources"></a>
### Sources

- **Where** `#w/:workspace/chat` · personal · member
- **Choices** No fixed list
- **Effect** Check supplied references in your private plan.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.plan.sources`

<a id="control.plan.reasoning"></a>
### Read Plan first reasoning

- **Where** `#w/{project}/chat` · personal · member
- **Choices** No fixed list
- **Effect** Expand Reasoning in a private Plan first research reply to read the explanation behind the choices.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.plan.reasoning`

<a id="control.plan.review"></a>
### Review proposed quests

- **Where** `#w/:workspace/chat` · personal · member
- **Choices** No fixed list
- **Effect** Inspect each brief, prerequisite and required proof before Start.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.plan.review`

<a id="control.plan.history"></a>
### Earlier plan reviews

- **Where** `#w/{project}/chat` · personal · member
- **Choices** No fixed list
- **Effect** Expand an earlier review in your private conversation to compare briefs and proof.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.plan.history`

<a id="control.plan.revisit"></a>
### Revisit choices

- **Where** `#w/:workspace/chat` · personal · member
- **Choices** No fixed list
- **Effect** Compare alternatives before sending a revised answer.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.plan.revisit`

<a id="control.quest.deliveryRecovery"></a>
### Open delivery recovery

- **Where** `#w/{project}/quest/{quest}` · quest · global owner
- **Choices** No fixed list
- **Effect** Open a stuck delivery from the board to review the next step.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.deliveryRecovery`

<a id="control.schedule.runs.more"></a>
### Older cleanup runs

- **Where** `#schedules` · global · global owner
- **Choices** No fixed list
- **Effect** Expand the next page of thread cleanup history.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.schedule.runs.more`

<a id="control.schedule.runs.all"></a>
### All cleanup runs

- **Where** `#schedules` · global · global owner
- **Choices** No fixed list
- **Effect** Show all recorded thread cleanup runs.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.schedule.runs.all`

<a id="control.schedule.runs.fewer"></a>
### Fewer cleanup runs

- **Where** `#schedules` · global · global owner
- **Choices** No fixed list
- **Effect** Collapse cleanup history to the latest runs.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.schedule.runs.fewer`

<a id="control.quest.details"></a>
### Quest details

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Inspect the plan, decisions and amendments.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.details`

<a id="control.quest.findings"></a>
### Problems found

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Inspect open and resolved Angel findings.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.findings`

<a id="control.quest.changes"></a>
### Changes

- **Where** `#w/:workspace/quest/:quest/changes/quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Compare the quest with its base.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.changes`

<a id="control.quest.diff.task"></a>
### Task changes

- **Where** `#w/:workspace/quest/:quest/changes/quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Narrow a diff to one task.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.diff.task`

<a id="control.quest.diff.commit"></a>
### Commit changes

- **Where** `#w/:workspace/quest/:quest/changes/quest` · quest · global owner
- **Choices** No fixed list
- **Effect** Inspect a single revision.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.diff.commit`

<a id="control.quest.agents"></a>
### Agents

- **Where** `#w/:workspace/quest/:quest/agents` · quest · global owner
- **Choices** No fixed list
- **Effect** Inspect runs for this quest.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.agents`

<a id="control.quest.proof"></a>
### Proof

- **Where** `#w/:workspace/quest/:quest/proof` · quest · global owner
- **Choices** No fixed list
- **Effect** Read command results and independent Angel evidence.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.proof`

<a id="control.quest.shots"></a>
### Compare pictures

- **Where** `#w/:workspace/quest/:quest/proof` · quest · global owner
- **Choices** No fixed list
- **Effect** Switch between before and after evidence.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.shots`

<a id="control.quest.release"></a>
### Review delivery

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Check the proposed release and its destination before approval.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.release`

<a id="control.quest.try"></a>
### Try live version

- **Where** `#w/:workspace/quest/:quest` · quest · member
- **Choices** No fixed list
- **Effect** Follow the available delivery link.
- **Risk** read · **Reversibility** none · **Policy eligible** no
- **Sources** `control.quest.try`

<a id="exclusions"></a>
## Exclusions

Internal steps serve Ichor itself. Protected steps stay in their original interface.

<a id="excluded-control.github.create"></a>
**`control.github.create`** (protected-ui) — Creating the GitHub App exchanges credentials through the owner’s browser.

<a id="excluded-control.github.install"></a>
**`control.github.install`** (protected-ui) — Repository grants require confirmation at GitHub.

<a id="excluded-control.github.revoke"></a>
**`control.github.revoke`** (protected-ui) — Remove the installation or its grants directly at GitHub.

<a id="excluded-control.quota.login"></a>
**`control.quota.login`** (protected-ui) — Only the owner enters gateway credentials in the private quota page.

<a id="excluded-control.quota.frame"></a>
**`control.quota.frame`** (protected-ui) — Account details and the authenticated quota session stay in the owner’s frame.

<a id="excluded-control.logo.upload"></a>
**`control.logo.upload`** (protected-ui) — Choose and upload a local image using the file picker.

<a id="excluded-order.agent.code"></a>
**`order.agent.code`** (protected-ui) — The one-time pairing command carries a credential. Generate it on Servers.

<a id="excluded-order.agent.revoke"></a>
**`order.agent.revoke`** (protected-ui) — Taking back the key disconnects the agent and stops automatic pairing.

<a id="excluded-order.rent.key"></a>
**`order.rent.key`** (protected-ui) — Only the owner can enter and verify a provider credential in Settings.

<a id="excluded-order.rent.key.gone"></a>
**`order.rent.key.gone`** (protected-ui) — Removing a key can end machines that depend on it.

<a id="excluded-order.rent.console"></a>
**`order.rent.console`** (protected-ui) — Only the requesting owner session may receive live command output.

<a id="excluded-control.rent.console.command"></a>
**`control.rent.console.command`** (protected-ui) — A shell command can change files or expose credentials.

<a id="excluded-control.rent.console.health"></a>
**`control.rent.console.health`** (protected-ui) — Health runs commands on an awake rental.

<a id="excluded-control.rent.console.logs"></a>
**`control.rent.console.logs`** (protected-ui) — Private logs return only to the requesting owner socket.

<a id="excluded-control.rent.console.models"></a>
**`control.rent.console.models`** (protected-ui) — Testing models makes real provider requests.

<a id="excluded-control.rent.copyIp"></a>
**`control.rent.copyIp`** (protected-ui) — The network address stays on the owner's device.

<a id="excluded-control.server.pair"></a>
**`control.server.pair`** (protected-ui) — Pair without SSH and Pair again create a single-use login.

<a id="excluded-order.server--field--ssh"></a>
**`order.server:ssh`** (protected-ui) — The destination is private and can initiate automatic agent setup.

<a id="excluded-order.server--field--gods"></a>
**`order.server:gods`** (protected-ui) — Only beta-gods may host Gods and Angels.

<a id="excluded-control.servers.rent.go"></a>
**`control.servers.rent.go`** (protected-ui) — Resuming all rentals may incur new charges.

<a id="excluded-control.server.ssh"></a>
**`control.server.ssh`** (protected-ui) — Changing the SSH destination can install and pair an agent.

<a id="excluded-control.server.gods"></a>
**`control.server.gods`** (protected-ui) — The dedicated God and Angel placement cannot be reassigned.

<a id="excluded-order.rent.wake"></a>
**`order.rent.wake`** (protected-ui) — Wake now can incur charges and requires fresh wallet and capacity checks.

<a id="excluded-order.rent.go"></a>
**`order.rent.go`** (protected-ui) — Restarting rentals can immediately resume spending.

<a id="excluded-order.rent.end"></a>
**`order.rent.end`** (protected-ui) — Ending all machines may destroy disks after backup.

<a id="excluded-order.server.gone"></a>
**`order.server.gone`** (protected-ui) — Removal revokes access and can retire a rented machine.

<a id="excluded-order.watch.servers"></a>
**`order.watch.servers`** (internal) — Subscription heartbeat that gates live server and container telemetry to the open Servers page.

<a id="excluded-order.people.unadd--field--project"></a>
**`order.people.unadd:project`** (internal) — The current workspace binds invitation cancellation. A caller cannot override that scope.

<a id="excluded-order.people.remove--field--project"></a>
**`order.people.remove:project`** (internal) — The roster being reviewed binds removal to this workspace. Changing workspace requires a new review.

<a id="excluded-control.fresh.drop"></a>
**`control.fresh.drop`** (protected-ui) — Review the selected pending messages before dropping them from a fresh start.

<a id="excluded-control.fresh.forget"></a>
**`control.fresh.forget`** (protected-ui) — Clearing saved facts needs the owner’s explicit choice in Start fresh.

<a id="excluded-control.home.local.list"></a>
**`control.home.local.list`** (protected-ui) — Private paths are visible only in the workspace file browser.

<a id="excluded-control.home.local.read"></a>
**`control.home.local.read`** (protected-ui) — Current and historical file bodies stay in the private editor.

<a id="excluded-control.home.local.history"></a>
**`control.home.local.history`** (protected-ui) — Local commit details may identify private files and authors.

<a id="excluded-control.home.local.save"></a>
**`control.home.local.save`** (protected-ui) — The editor checks the base commit before replacing trusted local instructions.

<a id="excluded-control.home.save.remove"></a>
**`control.home.save.remove`** (protected-ui) — Removing owner files needs review of the selected paths and base versions.

<a id="excluded-control.habit.create"></a>
**`control.habit.create`** (protected-ui) — Creating a recurring owner instruction requires private review of the wish and destination.

<a id="excluded-control.habit.text"></a>
**`control.habit.text`** (protected-ui) — Changing what a routine asks changes the owner instructions it dispatches.

<a id="excluded-control.habit.tidyOnly"></a>
**`control.habit.tidyOnly`** (protected-ui) — A cleanup restriction cannot be lifted by a routine edit.

<a id="excluded-order.look"></a>
**`order.look`** (internal) — Viewing a chat advances the signed-in reader’s timestamp. A command cannot establish that they read it.

<a id="excluded-order.push.look"></a>
**`order.push.look`** (internal) — Visibility heartbeats suppress duplicate alerts and require the browser’s private push endpoint.

<a id="excluded-order.words"></a>
**`order.words`** (protected-ui) — Bulk replacement can erase the owner’s entire vocabulary. Review individual changes in Voice.

<a id="excluded-order.word.gone"></a>
**`order.word.gone`** (protected-ui) — Removing an owner’s spelling and all its corrections requires deliberate selection in Voice.

<a id="excluded-control.dictation.refused"></a>
**`control.dictation.refused`** (protected-ui) — Dismiss a correction beside the draft. Its private word pair stays in this browser.

<a id="excluded-control.effects.offered"></a>
**`control.effects.offered`** (internal) — The browser records that the one-time sound invitation appeared, even if unanswered.

<a id="excluded-control.effects.preview"></a>
**`control.effects.preview`** (protected-ui) — Preview audio requires a local gesture to unlock playback.

<a id="excluded-control.notifications.permission"></a>
**`control.notifications.permission`** (protected-ui) — Only the browser or operating system can grant or revoke notification permission.

<a id="excluded-control.notifications.timezone"></a>
**`control.notifications.timezone`** (internal) — Quiet hours use the subscribing device’s time zone, detected automatically.

<a id="excluded-order.inbox.snooze"></a>
**`order.inbox.snooze`** (protected-ui) — Set or clear a private reminder on the open Inbox question you can answer.

<a id="excluded-control.inbox.project"></a>
**`control.inbox.project`** (protected-ui) — The Inbox project filter is a browser-local navigation choice tied to the signed-in reader and currently accessible projects.

<a id="excluded-control.teach.try.god"></a>
**`control.teach.try.god`** (protected-ui) — Choose an accessible God in the model trial. This browser remembers that selection for the next trial.

<a id="excluded-control.plan.scope"></a>
**`control.plan.scope`** (protected-ui) — Plan first remembers the selected projects per person and draft. Changing the draft scope needs the private planning screen.

<a id="excluded-control.changes.layout"></a>
**`control.changes.layout`** (protected-ui) — Select split, unified or automatic layout in a file comparison. The available width controls split view.

<a id="excluded-control.changes.wrap"></a>
**`control.changes.wrap`** (protected-ui) — Line wrapping is local to the browser’s file comparison viewer.

<a id="excluded-control.changes.hideGenerated"></a>
**`control.changes.hideGenerated`** (protected-ui) — Show or hide generated files in the local comparison without changing the reviewed patch.

<a id="excluded-order.typing"></a>
**`order.typing`** (internal) — Transient presence reflects real composer activity.

<a id="excluded-order.feast"></a>
**`order.feast`** (internal) — The effects renderer acknowledges deliveries already celebrated on screen.

<a id="excluded-control.quest.releaseGoal"></a>
**`control.quest.releaseGoal`** (protected-ui) — Choose the release metric on the open quest. An attached goal cannot be replaced there.

<a id="excluded-control.quest.retry.confirm"></a>
**`control.quest.retry.confirm`** (protected-ui) — Only the viewer can confirm Try again against the exact quest and task state shown in the open preview.

<a id="excluded-control.quest.retry.cancel"></a>
**`control.quest.retry.cancel`** (protected-ui) — Cancel dismisses the active retry request on this device without restarting work.

<a id="excluded-control.quest.deadline.edit"></a>
**`control.quest.deadline.edit`** (protected-ui) — Only the owner’s active editor holds the unsaved local time and zone.

<a id="excluded-control.quest.deadline.cancel"></a>
**`control.quest.deadline.cancel`** (protected-ui) — Discarding an unsaved deadline requires the owner at the open editor.

<a id="excluded-control.quest.deadline.latest"></a>
**`control.quest.deadline.latest`** (protected-ui) — The owner compares the latest saved revision with the local draft before retrying.

<a id="excluded-control.quest.approveMissingVerdict"></a>
**`control.quest.approveMissingVerdict`** (protected-ui) — Only a direct owner answer to the current recovery question can invoke the three-attempt Flash exception with verified proof.

<a id="excluded-control.quest.delete"></a>
**`control.quest.delete`** (protected-ui) — Permanent removal requires the owner’s explicit targeted request and dependency checks.

<a id="excluded-control.quest.rejectDelete"></a>
**`control.quest.rejectDelete`** (protected-ui) — Reject and delete needs an explicit owner choice on the current question.

<a id="excluded-control.answer.secret"></a>
**`control.answer.secret`** (protected-ui) — Sensitive replies must stay inside the protected question form.

<a id="excluded-control.answer.correct"></a>
**`control.answer.correct`** (protected-ui) — Correcting an earlier reply requires its exact original request and revision.

<a id="excluded-control.answer.recommended"></a>
**`control.answer.recommended`** (protected-ui) — A suggestion is only a draft until the person chooses it.

<a id="excluded-control.answer.choose"></a>
**`control.answer.choose`** (protected-ui) — Choose an option on the open question. A single choice can send the answer immediately.

<a id="excluded-control.answer.inspect"></a>
**`control.answer.inspect`** (protected-ui) — Inspect opens an option’s picture on this device without submitting an answer.

<a id="excluded-control.output.view"></a>
**`control.output.view`** (protected-ui) — Preview and Source switch views for the open reply or report on this device.

<a id="excluded-control.output.expand"></a>
**`control.output.expand`** (protected-ui) — Expand opens a larger view of the selected output on this device.

<a id="excluded-control.output.copy"></a>
**`control.output.copy`** (protected-ui) — Copy source writes the selected output to this device’s clipboard.

<a id="excluded-control.chat.reply"></a>
**`control.chat.reply`** (protected-ui) — Select the visible message on the active composer before sending.

<a id="excluded-control.chat.cite"></a>
**`control.chat.cite`** (protected-ui) — Select authorized source material for this outgoing draft.

<a id="excluded-control.chat.copy"></a>
**`control.chat.copy`** (protected-ui) — Clipboard access belongs to the current device.

<a id="excluded-control.chat.outbox.edit"></a>
**`control.chat.outbox.edit`** (protected-ui) — Only the sender’s local outbox has the unsent text.

<a id="excluded-control.chat.outbox.delete"></a>
**`control.chat.outbox.delete`** (protected-ui) — Discarding an unsent message requires its sender on this device.

<a id="excluded-control.plan.grand"></a>
**`control.plan.grand`** (protected-ui) — The global owner selects participating workspaces in Grand God.

<a id="excluded-control.plan.choice"></a>
**`control.plan.choice`** (protected-ui) — Picking an alternative edits the author’s private reply.

<a id="excluded-control.plan.useFresh"></a>
**`control.plan.useFresh`** (protected-ui) — Only the person reviewing the recovered template on this device can replace it with a fresh copy.

<a id="excluded-control.plan.save"></a>
**`control.plan.save`** (protected-ui) — Save for later closes the planner while retaining unsent device input.

<a id="excluded-control.plan.retryStart"></a>
**`control.plan.retryStart`** (protected-ui) — Resume only the author’s interrupted launch with the original quest IDs.

<a id="excluded-control.plan.attach"></a>
**`control.plan.attach`** (protected-ui) — The owner picks private files directly on the planning device.

<a id="excluded-control.attachment.add"></a>
**`control.attachment.add`** (protected-ui) — The file picker needs a local selection.

<a id="excluded-control.attachment.remove"></a>
**`control.attachment.remove`** (protected-ui) — Only the active draft owns its pending attachments.

<a id="excluded-control.attachment.retry"></a>
**`control.attachment.retry`** (protected-ui) — Resuming an upload requires the device holding the file and transfer ID.

<a id="excluded-control.attachment.share"></a>
**`control.attachment.share`** (protected-ui) — The installed share target needs the user to select a destination.

<a id="excluded-control.attachment.mark"></a>
**`control.attachment.mark`** (protected-ui) — Drawing on a screenshot requires the local image editor.

<a id="excluded-control.attachment.undo"></a>
**`control.attachment.undo`** (protected-ui) — Only the editor has the pending mark history.

<a id="excluded-control.attachment.save"></a>
**`control.attachment.save`** (protected-ui) — Confirm the marked copy before attaching it to the draft.

<a id="excluded-control.attachment.download"></a>
**`control.attachment.download`** (protected-ui) — Saving a file requires authorized media access and a device destination.

<a id="excluded-control.attachment.play"></a>
**`control.attachment.play`** (protected-ui) — Playback uses the authorized local media player.

<a id="excluded-control.voice.dictate"></a>
**`control.voice.dictate`** (protected-ui) — Microphone permission and editable text belong to the current device.

<a id="excluded-control.voice.record"></a>
**`control.voice.record`** (protected-ui) — A person starts recording with the device microphone.

<a id="excluded-control.voice.stop"></a>
**`control.voice.stop`** (protected-ui) — Only the live recorder can finish the recording.

<a id="excluded-control.voice.cancel"></a>
**`control.voice.cancel`** (protected-ui) — Discarding a recording needs the originating recorder.

## Verify coverage

See [Settings coverage before release](delivery.md#settings-coverage-before-release) for the automatic check and the separate [writer tests](../../deploy/tests/admin-writers.ts) that verify saved changes.

For quest 131, the independent Flash Angel must check coverage, diagnostic evidence, authorization and unchanged state after inspection and previews. The integrated campaign still needs phone, WebKit, desktop and safe beta checks before claiming the full workflow works.

Run `bun deploy/product-docs.ts --write` to refresh this [generated guide](../../deploy/capability-docs.ts). See the [handbook checks](../../deploy/tests/capability-docs.ts), [independent inventory](../../deploy/tests/capability-audit.ts), [permission and evidence checks](../../deploy/tests/capability-read.ts) and [preview checks](../../deploy/tests/capability-preview.ts).
