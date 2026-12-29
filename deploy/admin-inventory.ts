/** Reviewed source assignments, independent of the joined adapters and writers.
 * Each row fixes ID, risk, intent, reversal and the exact source set.
 * Changes to writable coverage require reviewing the corresponding effect case. */
export const obligations = `
setting.god.models.fallback consequential workspace undo order.project:fallback setting.god.models.fallback
setting.god.models.god consequential workspace undo control.models.primary.god order.project:models setting.god.models.god
control.models.allowed.god consequential workspace undo control.models.allowed.god
setting.god.models.leader consequential workspace undo control.models.primary.leader setting.god.models.leader
control.models.allowed.leader consequential workspace undo control.models.allowed.leader
order.quest.model.leader consequential workspace undo control.quest.model.leader order.quest.model order.quest.model:id order.quest.model:leader order.quest.model:model order.quest.model:tier
setting.god.models.party consequential workspace undo control.models.primary.party setting.god.models.party
order.project.partyOrder protected protected-ui manual control.models.partyOrder order.project:partyOrder
order.project.allowed.party consequential workspace undo control.models.allowed.party order.project:allowed
order.quest.model.party consequential workspace undo control.quest.model.party order.quest.model:party
setting.god.models.judge consequential workspace undo control.models.primary.judge setting.god.models.judge
control.models.allowed.judge consequential workspace undo control.models.allowed.judge
order.quest.model.judge consequential workspace undo control.quest.model.judge order.quest.model:judge
setting.god.models.helper consequential workspace undo control.models.primary.helper setting.god.models.helper
control.models.allowed.helper consequential workspace undo control.models.allowed.helper
order.quest.model.helper consequential workspace undo control.quest.model.helper order.quest.model:helper
setting.god.models.sets consequential workspace undo control.models.balanced control.models.best control.models.saving setting.god.models.sets
setting.god.models.voiceDelivery consequential workspace undo control.voiceDelivery.mode control.voiceDelivery.model order.project:voiceDelivery setting.god.models.voiceDelivery
setting.god.general.name consequential workspace undo order.project:name setting.god.general.name
setting.god.general.url consequential workspace undo order.project:url setting.god.general.url
setting.god.general.repos consequential workspace undo order.project:repos setting.god.general.repos
setting.god.general.branch consequential workspace undo order.project:branch setting.god.general.branch
setting.god.live.push protected protected-ui manual order.project:push setting.god.live.push
setting.god.live.site consequential workspace undo order.project:live setting.god.live.site
setting.god.teach.words protected protected-ui manual order.project:routing setting.god.teach.words
setting.god.archive.archive protected protected-ui manual order.project:archived setting.god.archive.archive
setting.ichor.archive.back protected protected-ui manual control.archive.restore setting.ichor.archive.back
setting.ichor.archive.deleted protected protected-ui manual control.archive.delete control.archive.putBack order.project.delete order.project.delete:id order.project.delete:name order.project.delete:version order.project.delete:what setting.ichor.archive.deleted
setting.god.general.logo protected protected-ui manual order.logo order.logo:file order.logo:pick order.logo:project setting.god.general.logo
order.project protected protected-ui manual control.add.look control.add.new control.add.repos control.project.create order.project order.project:id
setting.ichor.github.app protected protected-ui manual control.github.state setting.ichor.github.app
setting.god.teach.cards protected protected-ui manual control.teach.workspace order.teach order.teach:project order.teach:rules setting.god.teach.cards
setting.god.teach.try protected protected-ui manual order.teach.try order.teach.try:project order.teach.try:wish setting.god.teach.try
order.teach.allow.workspace protected protected-ui manual order.teach.allow order.teach.allow:model order.teach.allow:project order.teach.allow:workspace
setting.ichor.teach.cards protected protected-ui manual control.teach.global setting.ichor.teach.cards
setting.ichor.teach.try protected protected-ui manual control.teach.try.global setting.ichor.teach.try
order.teach.allow.global protected protected-ui manual order.teach.allow:global
order.fresh.after protected protected-ui manual order.fresh:after order.fresh:drop order.fresh:forget order.fresh:project
control.quota read inspect none control.quota
order.model.star low workspace undo order.model.star order.model.star:model order.model.star:on
order.model.hear protected protected-ui manual order.model.hear order.model.hear:model order.model.hear:server
setting.god.servers.rule consequential fleet manual control.workspace.placement order.project:rule setting.god.servers.rule
setting.god.servers.servers consequential fleet manual control.workspace.workers order.project:servers setting.god.servers.servers
setting.ichor.servers.use consequential fleet manual control.servers.toggle order.server order.server:on setting.ichor.servers.use
setting.ichor.servers.add protected protected-ui manual control.servers.add setting.ichor.servers.add
setting.ichor.servers.remove protected protected-ui manual control.servers.remove setting.ichor.servers.remove
setting.ichor.rent.on protected fleet manual order.rent order.rent:on setting.ichor.rent.on
setting.ichor.rent.day_usd protected fleet manual order.rent:day_usd setting.ichor.rent.day_usd
setting.ichor.rent.month_usd protected fleet manual order.rent:month_usd setting.ichor.rent.month_usd
setting.ichor.rent.type protected fleet manual order.rent:type setting.ichor.rent.type
setting.ichor.rent.size protected fleet manual order.rent:cpu order.rent:memory_gb setting.ichor.rent.size
setting.ichor.rent.disk_gb protected fleet manual order.rent:disk_gb setting.ichor.rent.disk_gb
setting.ichor.rent.machines read inspect none setting.ichor.rent.machines
setting.ichor.rent.all_day_usd protected fleet manual order.rent:all_day_usd setting.ichor.rent.all_day_usd
setting.ichor.rent.all_month_usd protected fleet manual order.rent:all_month_usd setting.ichor.rent.all_month_usd
setting.ichor.rent.tools read inspect none setting.ichor.rent.tools
setting.ichor.rent.use protected fleet manual order.rent:use setting.ichor.rent.use
setting.ichor.rent.adaptive protected fleet manual order.rent:adaptive setting.ichor.rent.adaptive
setting.ichor.rent.wait_s protected fleet manual order.rent:wait_s setting.ichor.rent.wait_s
setting.ichor.rent.idle_min protected fleet manual order.rent:idle_min setting.ichor.rent.idle_min
setting.ichor.rent.delete_days protected fleet manual order.rent:delete_days setting.ichor.rent.delete_days
setting.ichor.rent.stop protected protected-ui manual control.servers.rent.stop order.rent.stop setting.ichor.rent.stop
setting.god.rent.on protected fleet manual order.rent.of order.rent.of:on setting.god.rent.on
setting.god.rent.day_usd protected fleet manual order.rent.of:day_usd setting.god.rent.day_usd
setting.god.rent.month_usd protected fleet manual order.rent.of:month_usd setting.god.rent.month_usd
setting.god.rent.type protected fleet manual order.rent.of:type setting.god.rent.type
setting.god.rent.size protected fleet manual order.rent.of:cpu order.rent.of:memory_gb setting.god.rent.size
setting.god.rent.disk_gb protected fleet manual order.rent.of:disk_gb setting.god.rent.disk_gb
setting.god.rent.machines read inspect none setting.god.rent.machines
setting.god.rent.key protected protected-ui manual setting.god.rent.key
order.rent.always protected fleet manual order.rent:always
order.rent.of.use protected fleet manual order.rent.of:use
order.rent.of.adaptive protected fleet manual order.rent.of:adaptive
order.rent.of.wait_s protected fleet manual order.rent.of:wait_s
order.rent.of.idle_min protected fleet manual order.rent.of:idle_min
order.rent.of.delete_days protected fleet manual order.rent.of:delete_days
order.rent.of.always protected fleet manual order.rent.of:always
control.fleet.capacity read inspect none control.fleet.capacity control.servers.machines
order.agent.list read inspect none control.servers.connections order.agent.list
order.server.quiet consequential fleet manual control.server.quiet.days order.server.quiet order.server.quiet:days order.server.quiet:on
order.agent.say protected protected-ui manual order.agent.say
order.rent.sleep protected protected-ui manual order.rent.sleep
setting.god.people.people read inspect none setting.god.people.people
setting.god.people.add protected protected-ui manual order.people.add order.people.add:email order.people.add:peopleRev order.people.add:project order.people.add:role setting.god.people.add
order.people.unadd protected protected-ui manual order.people.unadd order.people.unadd:email order.people.unadd:peopleRev
order.people.remove protected protected-ui manual order.people.remove order.people.remove:peopleRev order.people.remove:user
order.people.role protected protected-ui manual order.people.role order.people.role:peopleRev order.people.role:project order.people.role:role order.people.role:user
order.people.inviteOwner protected protected-ui manual order.people.inviteOwner order.people.inviteOwner:email order.people.inviteOwner:peopleRev order.people.inviteOwner:project
setting.god.memory.known read inspect none setting.god.memory.known
setting.god.memory.add protected protected-ui none order.memory.add order.memory.add:project order.memory.add:text setting.god.memory.add
setting.god.memory.fresh protected protected-ui none order.fresh setting.god.memory.fresh
order.memory.forget protected protected-ui none order.memory.forget order.memory.forget:memory order.memory.forget:project
order.leader.forget protected protected-ui none order.leader.forget order.leader.forget:id order.leader.forget:memory order.leader.forget:skill
setting.ichor.folder.home protected protected-ui manual order.home order.home:url setting.ichor.folder.home
order.home.local protected protected-ui none order.home.local order.home.local:ask order.home.local:base order.home.local:commit order.home.local:op order.home.local:path order.home.local:project order.home.local:text
order.home.list protected protected-ui none order.home.list order.home.list:ask
order.home.read protected protected-ui none order.home.read order.home.read:ask order.home.read:path order.home.read:version order.home.read:withPrev
order.home.history protected protected-ui none order.home.history order.home.history:ask order.home.history:path
order.home.save protected protected-ui manual order.home.save order.home.save:ask order.home.save:id order.home.save:ops order.home.save:strict order.home.save:why
order.home.takeBack protected protected-ui none order.home.takeBack order.home.takeBack:ask order.home.takeBack:version
order.home.refresh protected protected-ui none order.home.refresh order.home.refresh:ask
setting.ichor.skills.library read inspect none setting.ichor.skills.library
order.skills.list protected protected-ui none order.skills.list
order.skills.gateway read inspect none order.skills.gateway
order.skills.look protected protected-ui none order.skills.look
order.skills.text protected protected-ui none order.skills.text order.skills.text:name
order.skills.draft protected protected-ui none control.quest.makeSkill order.skills.draft order.skills.draft:action order.skills.draft:name order.skills.draft:revision order.skills.draft:source order.skills.draft:text
order.skills.accept protected protected-ui none order.skills.accept order.skills.accept:hash order.skills.accept:name
order.skills.take protected protected-ui none order.skills.take order.skills.take:hash order.skills.take:name order.skills.take:server
control.policy.inspect read inspect none control.policy.inspect setting.god.routines.policies
control.policy.draft protected protected-ui none control.policy.draft
control.policy.edit protected protected-ui none control.policy.edit
control.policy.review protected protected-ui none control.policy.review
control.policy.authorize protected protected-ui none control.policy.authorize
control.policy.pause protected protected-ui none control.policy.pause
control.policy.revoke protected protected-ui none control.policy.revoke
control.policy.undo protected protected-ui none control.policy.undo
setting.ichor.schedules.schedules read inspect none setting.ichor.schedules.schedules
setting.god.routines.schedules read inspect none setting.god.routines.schedules
setting.god.routines.night consequential work manual order.project:care setting.god.routines.night
order.schedule consequential work manual control.schedule.model control.schedule.on control.schedule.tz control.schedule.when order.schedule order.schedule:id order.schedule:model order.schedule:on order.schedule:tz order.schedule:when
order.habit consequential work manual control.habit.model control.habit.on control.habit.tz control.habit.when order.habit order.habit:id order.habit:model order.habit:on order.habit:project order.habit:text order.habit:tidyOnly order.habit:tz order.habit:when
order.habit.gone protected protected-ui none order.habit.gone order.habit.gone:id
order.schedule.run protected protected-ui none order.schedule.run order.schedule.run:id order.schedule.run:project
order.routine.undo protected protected-ui none order.routine.undo order.routine.undo:id
order.suggestion protected protected-ui none order.suggestion order.suggestion:id order.suggestion:what
order.todo read inspect none order.todo
setting.ichor.you.enter low device manual setting.ichor.you.enter
setting.ichor.you.godCaptionStyle protected protected-ui none order.god.captionStyle setting.ichor.you.godCaptionStyle
setting.ichor.you.account read inspect none setting.ichor.you.account
setting.ichor.you.out protected protected-ui none setting.ichor.you.out
setting.ichor.you.data protected protected-ui none setting.ichor.you.data
setting.ichor.notifications.on protected protected-ui none setting.ichor.notifications.on
setting.ichor.notifications.needs low device manual setting.ichor.notifications.needs
setting.ichor.notifications.live low device manual setting.ichor.notifications.live
setting.ichor.notifications.called low device manual setting.ichor.notifications.called
setting.ichor.notifications.quiet low device manual setting.ichor.notifications.quiet
setting.ichor.notifications.from low device manual setting.ichor.notifications.from
setting.ichor.notifications.to low device manual setting.ichor.notifications.to
setting.ichor.notifications.test protected protected-ui none setting.ichor.notifications.test
setting.ichor.look.read low device manual setting.ichor.look.read
setting.ichor.look.strength low device manual setting.ichor.look.strength
setting.ichor.look.sound low device manual control.effects.sound setting.ichor.look.sound
setting.ichor.look.volume low device manual setting.ichor.look.volume
setting.ichor.look.all protected protected-ui none setting.ichor.look.all
control.effects.anyway low device manual control.effects.anyway
control.voice.speed low device manual control.voice.speed
setting.ichor.voice.words consequential personal manual control.dictation.remember order.word order.word.add setting.ichor.voice.words
setting.ichor.about.version read inspect none setting.ichor.about.version
setting.ichor.about.data read inspect none setting.ichor.about.data
setting.ichor.about.keys protected protected-ui none control.servers.serviceKeys setting.ichor.about.keys
order.inbox.priority low personal manual control.inbox.priority order.inbox.priority
move.go protected protected-ui none move.go
move.change protected protected-ui none move.change
move.stop protected protected-ui none move.stop
move.push protected protected-ui none move.push
move.pause consequential move manual move.pause
move.resume consequential move manual move.resume
move.again consequential move none move.again
move.anyway consequential move none move.anyway
move.first consequential move none move.first
move.model consequential move none move.model
move.say protected protected-ui none move.say order.quest
move.join protected protected-ui none move.join
move.later consequential move none move.later
move.make protected protected-ui none move.make
move.back protected protected-ui none move.back
order.quest.retryPreview read inspect none control.quest.retry.expand control.quest.retry.reload order.quest.retryPreview
order.quest.watch protected protected-ui manual order.quest.watch
order.quest.deadline protected protected-ui none order.quest.deadline
control.quest.reject protected protected-ui none control.quest.reject
control.quest.help protected protected-ui none control.quest.help
control.quest.help.retry protected protected-ui none control.quest.help.retry
control.quest.back.broken protected protected-ui none control.quest.back.broken
control.quest.back.cancel protected protected-ui none control.quest.back.cancel
control.quest.back.confirm protected protected-ui none control.quest.back.confirm
control.quest.back.quest protected protected-ui none control.quest.back.quest
control.quest.back.repair protected protected-ui none control.quest.back.repair
control.chat.quest protected protected-ui none control.chat.quest
order.answer protected protected-ui none order.answer
order.say protected protected-ui none order.say
order.older read inspect none order.older
order.quests.older read inspect none order.quests.older
order.search read inspect none control.search.dates control.search.filters control.search.literal control.search.remove control.search.requester control.search.reset control.search.screenshots control.search.state order.search
control.search.decision read inspect none control.search.decision
control.search.source read inspect none control.search.source
order.note.retry protected protected-ui none order.note.retry
order.tavern protected protected-ui none order.tavern
order.leader.name protected protected-ui none order.leader order.leader:name
order.leader.field protected protected-ui none order.leader:field
order.leader.avatar protected protected-ui none order.leader:avatar
order.leader.archive protected protected-ui none order.leader:archive
order.leader.restore protected protected-ui none order.leader:restore
order.brainstorm.resume read inspect none control.plan.resume order.brainstorm:resume
order.brainstorm.template protected protected-ui none control.plan.template order.brainstorm:template
order.brainstorm.list read inspect none order.brainstorm:list
order.brainstorm.get read inspect none order.brainstorm:get
order.brainstorm.send protected protected-ui none order.brainstorm order.brainstorm:send
order.brainstorm.retry protected protected-ui none order.brainstorm:retry
order.brainstorm.reviewed protected protected-ui none order.brainstorm:reviewed
order.brainstorm.start protected protected-ui none order.brainstorm:start
order.news protected protected-ui none order.news
control.nav.home read inspect none control.nav.home
control.nav.menu read inspect none control.nav.menu
control.nav.workspace read inspect none control.nav.workspace
control.nav.chat read inspect none control.nav.chat
control.nav.board read inspect none control.nav.board
control.nav.todo read inspect none control.nav.todo
control.nav.leaders read inspect none control.nav.leaders
control.nav.trophies read inspect none control.nav.trophies
control.nav.history read inspect none control.nav.history
control.nav.quest read inspect none control.nav.quest
control.nav.agents read inspect none control.nav.agents
control.nav.agent read inspect none control.nav.agent
control.nav.god read inspect none control.nav.god
control.nav.inbox read inspect none control.nav.inbox
control.inbox.entry read inspect none control.inbox.entry
control.inbox.questions read inspect none control.inbox.questions
control.inbox.decisions read inspect none control.inbox.decisions
control.inbox.impact read inspect none control.inbox.impact
control.inbox.more read inspect none control.inbox.more
control.chat.next read inspect none control.chat.next
control.chat.fold read inspect none control.chat.fold
control.chat.unread read inspect none control.chat.unread
control.chat.retryUnread read inspect none control.chat.retryUnread
control.chat.latest read inspect none control.chat.latest
control.chat.replyTarget read inspect none control.chat.replyTarget
control.chat.citation read inspect none control.chat.citation
control.plan.sources read inspect none control.plan.sources
control.plan.reasoning read inspect none control.plan.reasoning
control.plan.review read inspect none control.plan.review
control.plan.history read inspect none control.plan.history
control.plan.revisit read inspect none control.plan.revisit
control.quest.deliveryRecovery read inspect none control.quest.deliveryRecovery
control.schedule.runs.more read inspect none control.schedule.runs.more
control.schedule.runs.all read inspect none control.schedule.runs.all
control.schedule.runs.fewer read inspect none control.schedule.runs.fewer
control.quest.details read inspect none control.quest.details
control.quest.findings read inspect none control.quest.findings
control.quest.changes read inspect none control.quest.changes
control.quest.diff.task read inspect none control.quest.diff.task
control.quest.diff.commit read inspect none control.quest.diff.commit
control.quest.agents read inspect none control.quest.agents
control.quest.proof read inspect none control.quest.proof
control.quest.shots read inspect none control.quest.shots
control.quest.release read inspect none control.quest.release
control.quest.try read inspect none control.quest.try
`

export const excludedSources = `
control.github.create protected-ui
control.github.install protected-ui
control.github.revoke protected-ui
control.quota.login protected-ui
control.quota.frame protected-ui
control.logo.upload protected-ui
order.agent.code protected-ui
order.agent.revoke protected-ui
order.rent.key protected-ui
order.rent.key.gone protected-ui
order.rent.console protected-ui
control.rent.console.command protected-ui
control.rent.console.health protected-ui
control.rent.console.logs protected-ui
control.rent.console.models protected-ui
control.rent.copyIp protected-ui
control.server.pair protected-ui
order.server:ssh protected-ui
order.server:gods protected-ui
control.servers.rent.go protected-ui
control.servers.rent.recover protected-ui
control.server.ssh protected-ui
control.server.gods protected-ui
order.rent.wake protected-ui
order.rent.go protected-ui
order.rent.end protected-ui
order.rent.archive protected-ui
order.rent.retire protected-ui
order.server.gone protected-ui
order.people.unadd:project internal
order.people.remove:project internal
control.fresh.drop protected-ui
control.fresh.forget protected-ui
control.home.local.list protected-ui
control.home.local.read protected-ui
control.home.local.history protected-ui
control.home.local.save protected-ui
control.home.save.remove protected-ui
control.habit.create protected-ui
control.habit.text protected-ui
control.habit.tidyOnly protected-ui
order.watch.servers internal
order.look internal
order.push.look internal
order.words protected-ui
order.word.gone protected-ui
control.dictation.refused protected-ui
control.effects.offered internal
control.effects.preview protected-ui
control.notifications.permission protected-ui
control.notifications.timezone internal
order.inbox.snooze protected-ui
control.inbox.project protected-ui
control.teach.try.god protected-ui
control.plan.scope protected-ui
control.changes.layout protected-ui
control.changes.wrap protected-ui
control.changes.hideGenerated protected-ui
order.typing internal
order.feast internal
control.quest.releaseGoal protected-ui
control.quest.retry.confirm protected-ui
control.quest.retry.cancel protected-ui
control.quest.deadline.edit protected-ui
control.quest.deadline.cancel protected-ui
control.quest.deadline.latest protected-ui
control.quest.approveMissingVerdict protected-ui
control.quest.delete protected-ui
control.quest.rejectDelete protected-ui
control.answer.secret protected-ui
control.answer.correct protected-ui
control.answer.recommended protected-ui
control.answer.choose protected-ui
control.answer.inspect protected-ui
control.output.view protected-ui
control.output.expand protected-ui
control.output.copy protected-ui
control.chat.reply protected-ui
control.chat.cite protected-ui
control.chat.copy protected-ui
control.chat.outbox.edit protected-ui
control.chat.outbox.delete protected-ui
control.plan.grand protected-ui
control.plan.choice protected-ui
control.plan.useFresh protected-ui
control.plan.save protected-ui
control.plan.retryStart protected-ui
control.plan.attach protected-ui
control.attachment.add protected-ui
control.attachment.remove protected-ui
control.attachment.retry protected-ui
control.attachment.share protected-ui
control.attachment.mark protected-ui
control.attachment.undo protected-ui
control.attachment.save protected-ui
control.attachment.download protected-ui
control.attachment.play protected-ui
control.voice.dictate protected-ui
control.voice.record protected-ui
control.voice.stop protected-ui
control.voice.cancel protected-ui
`
