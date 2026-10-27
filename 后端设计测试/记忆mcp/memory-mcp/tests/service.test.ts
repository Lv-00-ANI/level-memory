import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.ts'
import { isMemError } from '../src/core/errors.ts'
import { MemoryService } from '../src/service.ts'

async function withService<T>(fn: (service: MemoryService, home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(process.cwd(), '.tmp-service-'))
  const config = loadConfig({ home, env: { MEMORY_HOME: home }, clock: () => new Date() })
  const service = await MemoryService.open(config)
  try {
    return await fn(service, home)
  } finally {
    service.close()
    rmSync(home, { recursive: true, force: true })
  }
}

const M1 = {
  content: '# Pod CrashLoopBackOff 排查\n先用 kubectl logs --previous，再看 describe 与 probe。',
  facets: ['domain:k8s', 'task:debug', 'artifact:pod', 'symptom:crashloop'],
  label: 'k8s-pod-crashloop',
}

const M2 = {
  content: '# Service Mesh 选型\n对比 istio 与 linkerd 的运维成本。',
  facets: ['domain:k8s', 'task:design', 'artifact:service'],
}

const ELEMENT = { content: '随手记：周五前整理桌面。' }

test('write → concept; element stays an element', async () => {
  await withService(async (service) => {
    const m1 = await service.write(M1)
    assert.equal(m1.gaze, 'up')
    assert.match(m1.concept_id ?? '', /^c_[0-9a-f]{12}$/)
    assert.equal(m1.label, 'k8s-pod-crashloop')

    const element = await service.write(ELEMENT)
    assert.equal(element.gaze, 'none')
    assert.equal(element.concept_id, null)

    const entry = service.read(element.memory_id).entry
    assert.equal(entry.frontmatter.gaze, 'none')
    assert.deepEqual(entry.frontmatter.facets, [])
    assert.match(entry.body, /整理桌面/)
  })
})

test('writing identical content is deduplicated', async () => {
  await withService(async (service) => {
    const first = await service.write(M1)
    const second = await service.write(M1)
    assert.equal(second.deduped, true)
    assert.equal(second.memory_id, first.memory_id)
    assert.equal(service.stats().memories, 1)
  })
})

test('concept ids are content-addressed and survive a reopen', async () => {
  const home = mkdtempSync(join(process.cwd(), '.tmp-service-'))
  try {
    const config = loadConfig({ home, env: { MEMORY_HOME: home } })
    const first = await MemoryService.open(config)
    const written = await first.write(M1)
    const label = first.lattice({ concept: written.concept_id! }) as { id: string; label: string }
    first.close()

    const second = await MemoryService.open(config)
    const found = second.lattice({ concept: 'k8s-pod-crashloop' }) as { id: string; label: string }
    assert.equal(found.id, written.concept_id)
    assert.equal(label.label, 'k8s-pod-crashloop')
    const search = await second.search({ query: 'kubectl' })
    assert.equal(search.candidates[0]?.memory_id, written.memory_id)
    second.close()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('suspend removes the concept but keeps the memory; gaze up restores the same id', async () => {
  await withService(async (service) => {
    const written = await service.write(M1)
    const before = written.concept_id

    const suspended = await service.gaze({ memory_id: written.memory_id, gaze: 'none' })
    assert.equal(suspended.gaze, 'none')
    assert.equal(suspended.concept_id, null)
    assert.equal(service.stats().concepts, 0)
    assert.match(service.read(written.memory_id).entry.body, /CrashLoopBackOff/)

    const resumed = await service.gaze({ memory_id: written.memory_id, gaze: 'up' })
    assert.equal(resumed.gaze, 'up')
    assert.equal(resumed.concept_id, before)
  })
})

test('labels are global names: a different intent cannot reuse one', async () => {
  await withService(async (service) => {
    await service.write(M1)
    const before = service.stats().memories
    await assert.rejects(
      () => service.write({ ...M2, label: 'k8s-pod-crashloop' }),
      (error: unknown) => isMemError(error) && error.code === 'E_CONCEPT',
    )
    assert.equal(service.stats().memories, before)
  })
})

test('search uses concept routing, lexical and exact channels', async () => {
  await withService(async (service) => {
    const m1 = await service.write(M1)
    const m2 = await service.write(M2)

    const classified = await service.search({ query: 'k8s pod' })
    assert.equal(classified.classified, true)
    assert.ok(classified.concept_ids.length > 0)

    const lexical = await service.search({ query: 'kubectl' })
    assert.equal(lexical.candidates[0]?.memory_id, m1.memory_id)
    assert.ok(lexical.candidates[0]?.channels.includes('lexical'))

    const exact = await service.search({ query: 'CrashLoopBackOff' })
    assert.ok(exact.candidates.some((candidate) => candidate.memory_id === m1.memory_id))
    assert.ok(
      exact.candidates.some((candidate) => candidate.channels.includes('exact') || candidate.channels.includes('lexical')),
    )

    const byConcept = await service.search({ concept: 'k8s-pod-crashloop' })
    assert.deepEqual(
      byConcept.candidates.map((candidate) => candidate.memory_id),
      [m1.memory_id],
    )
    assert.ok(m2.memory_id)

    const unknown = service.search({ concept: 'does-not-exist' })
    await assert.rejects(unknown, /unknown concept or label/)
  })
})

test('context is deterministic, budgeted, excludes elements and records its audit', async () => {
  await withService(async (service) => {
    await service.write(M1)
    await service.write(M2)
    await service.write(ELEMENT)

    const first = await service.context({ budget: 200 })
    assert.ok(first.plan.tokens <= 200)
    assert.match(first.plan.text, /\[memory:S1\]/)
    assert.match(first.plan.text, /degraded=s0,s1,slot/)
    assert.equal(first.plan.degraded.length, 3)
    assert.equal(first.recorded, true)
    assert.doesNotMatch(first.plan.text, /整理桌面/)

    const second = await service.context({ budget: 200 })
    assert.equal(second.plan.injection_id, first.plan.injection_id)
    assert.equal(second.recorded, false)

    const audit = service.audit({ injection_id: first.plan.injection_id }) as {
      injection_id: string
      delivery: string
      degraded: unknown[]
      reconstructed_text: string
    }
    assert.equal(audit.injection_id, first.plan.injection_id)
    assert.equal(audit.delivery, 'tail')
    assert.equal(audit.degraded.length, 3)
    assert.equal(audit.reconstructed_text, first.plan.text, 'audit must rebuild the exact injected text')
  })
})

test('update bumps the version and keeps the previous version readable', async () => {
  await withService(async (service) => {
    const written = await service.write(M1)
    const updated = await service.update({
      memory_id: written.memory_id,
      content: '# Pod CrashLoopBackOff 排查\n补充：先确认是否 OOMKilled。',
      base_version: 1,
      facets: M1.facets,
      label: M1.label,
      reason: 'add OOM check',
    })
    assert.equal(updated.version, 2)
    assert.match(service.read(written.memory_id).entry.body, /OOMKilled/)
    assert.match(service.read(written.memory_id, 1).entry.body, /probe/)
    await assert.rejects(
      () =>
        service.update({
          memory_id: written.memory_id,
          content: 'stale write',
          base_version: 1,
          facets: M1.facets,
        }),
      (error: unknown) => isMemError(error) && error.code === 'E_VERSION',
    )
  })
})

test('hook session binding attributes writes to the harness session', async () => {
  await withService(async (service) => {
    service.session('bind', 'dsh-session-42')
    await service.write(M1)
    const status = service.session('status') as { active: { session_id: string; source: string }; sessions: string[] }
    assert.equal(status.active.session_id, 'dsh-session-42')
    assert.equal(status.active.source, 'hook')
    assert.ok(status.sessions.includes('dsh-session-42'))
    const events = service.sessions.read('dsh-session-42')
    assert.ok(events.some((event) => event.type === 'memory.write'))
    assert.ok(events.every((event) => event.session === 'dsh-session-42'))
  })
})

test('rebuild reproduces the same memories and concepts from the content layer', async () => {
  await withService(async (service) => {
    const m1 = await service.write(M1)
    const m2 = await service.write(M2)
    const before = service.stats()
    const rebuilt = await service.rebuild()
    const after = service.stats()
    assert.equal(rebuilt.memories, 2)
    assert.equal(after.memories, before.memories)
    assert.equal(after.concepts, before.concepts)
    assert.equal(service.read(m1.memory_id).entry.frontmatter.concept_id, m1.concept_id)
    assert.equal(service.read(m2.memory_id).entry.frontmatter.concept_id, m2.concept_id)
  })
})
