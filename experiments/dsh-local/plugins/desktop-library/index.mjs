import { join } from 'node:path'
import { apply as bridge } from '../service-bridge/src/index.ts'
import { startSessionCapture, inject as captureServices } from '../turn-capture/src/session-capture.ts'
import { archivePath, eventPath, serveArchiveStatus, serveArchiveEvent } from './archive-control.mjs'
import { managementHandler, managementPath } from './library-management.mjs'
import { apply as recall, inject as recallServices } from '../memory-tools/src/index.ts'

// Desktop 0.3 has no per-step Knowledge policy. Event and Me calls check scope at execution.
export const name = 'asterism-desktop-library'
export const inject = ['connection']
export function apply(ctx) {
  bridge(ctx, { managedBackend: true, sessionLibraries: true, desktopEvents: true })
  ctx.inject(captureServices, scope => {
    const control = startSessionCapture(scope, {
      stateDirectory: join(process.env.DSH_HOME, 'asterism-capture'), compactTools: true,
    })
    scope.inject(['sessionPersistence'], bound => {
      bound.effect(() => ctx.connection.fetch.register({ path: managementPath, methods: ['POST'],
        requestBody: 'buffered', fetch: managementHandler(bound, control) }))
      bound.effect(() => ctx.connection.fetch.register({ path: archivePath, methods: ['GET', 'POST'],
        requestBody: 'buffered', fetch: request => serveArchiveStatus(bound, request, control) }))
      bound.effect(() => ctx.connection.fetch.register({ path: eventPath, methods: ['GET', 'POST'],
        requestBody: 'buffered', fetch: request => serveArchiveEvent(bound, request, control) }))
    })
  })
  ctx.inject([...recallServices, 'llm', 'memoryhubLibraryBackend'], scope =>
    recall(scope, { sessionLibraries: true, desktopEvents: true }))
}
