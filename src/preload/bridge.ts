import type { BuildlogApi } from '@shared/types'

/**
 * `window.buildlog`, put on the page by the native window before any of the page's own code runs.
 * Calls go out as text and come back as text: "+" and the answer, or "-" and what went wrong.
 */
interface Port { postMessage(message: [channel: string, args: string]): Promise<string | null> }
const port = (window as any).webkit.messageHandlers.buildlog as Port

const ask = async (channel: string, args: unknown[]): Promise<any> => {
  const answer = await port.postMessage([channel, JSON.stringify(args)])
  if (!answer) return undefined
  if (answer[0] === '-') throw new Error(answer.slice(1))
  return answer.length > 1 ? JSON.parse(answer.slice(1)) : undefined
}
const call = (channel: string) => (...args: unknown[]) => ask(channel, args)

const listeners = new Map<string, Set<(value: any) => void>>()
const listen = <T>(channel: string) => (listener: (value: T) => void) => {
  const set = listeners.get(channel) ?? new Set()
  listeners.set(channel, set.add(listener))
  return () => void set.delete(listener)
}
Object.defineProperty(window, '__buildlog', { value: (channel: string, value: unknown) => {
  for (const listener of [...(listeners.get(channel) ?? [])]) listener(value)
} })

const api: BuildlogApi = {
  platform: 'darwin',
  prefs: (window as any).__prefs ?? {},
  savePrefs: call('save-prefs'),
  listProjects: call('projects'),
  arrange: call('arrange'),
  renameSession: call('rename-session'),
  renameProject: call('rename-project'),
  deleteSession: call('delete-session'),
  deleteProject: call('delete-project'),
  restoreDeleted: call('restore-deleted'),
  listEntries: call('entries'),
  getEntry: call('entry'),
  getT3Usage: call('t3-usage'),
  getUsage: call('usage'),
  getPlanLimits: call('plan-limits'),
  getProviderLimits: call('provider-limits'),
  search: call('search'),
  searchSession: call('search-session'),
  getSyncStatus: call('sync-status'),
  syncNow: call('sync-now'),
  getSettings: call('settings'),
  updateSettings: call('update-settings'),
  addRoot: call('add-root'),
  getDataInfo: call('data-info'),
  revealData: call('reveal-data'),
  revealTranscript: call('reveal-transcript'),
  getClaudeStatus: call('claude-status'),
  getDoc: call('doc'),
  estimateAi: call('estimate'),
  generateDoc: call('generate-doc'),
  listQuestions: call('questions'),
  ask: call('ask'),
  clearQuestions: call('clear-questions'),
  cancelAi: call('cancel-ai'),
  exportSession: call('export'),
  projectTimeline: call('project-timeline'),
  searchProject: call('search-project'),
  getWhatsNew: call('whats-new'),
  syncWhatsNew: call('sync-whats-new'),
  getPlan: call('plan'),
  getPlans: call('plans'),
  savePlan: call('save-plan'),
  createDraftPlan: call('create-draft-plan'),
  renamePlanProject: call('rename-plan-project'),
  deleteDraftPlan: call('delete-draft-plan'),
  mapPlanProject: call('map-plan-project'),
  // The window waits for what was sent before it closes, so sending is enough.
  savePlanNow: (projectId, doc) => {
    void ask('save-plan', [projectId, doc]).catch(() => {})
    return true
  },
  storySetup: call('story-setup'),
  estimateStory: call('story-estimate'),
  generateStory: call('story-generate'),
  getStory: call('story'),
  getStorySources: call('story-sources'),
  saveStorySection: call('story-save-section'),
  undoStoryDoc: call('story-undo'),
  rewriteStorySection: call('story-rewrite-section'),
  writeInterviewNotes: call('story-interview'),
  dismissStoryCheck: call('story-dismiss-check'),
  deleteStory: call('story-delete'),
  exportStory: call('story-export'),
  listChats: call('chats'),
  providerStatus: call('provider-status'),
  connectProvider: call('connect-provider'),
  providerModels: call('provider-models'),
  startChat: call('start-chat'),
  sendChat: call('send-chat'),
  answerChat: call('answer-chat'),
  stopChat: call('stop-chat'),
  setChatOptions: call('chat-options'),
  chatElsewhere: call('chat-elsewhere'),
  chooseFolder: call('choose-folder'),
  onChatEvent: listen('chat-event'),
  onPlanLimits: listen('plan-limits'),
  onProviderLimits: listen('provider-limits'),
  onChanged: listen('changed'),
  onPlanChanged: listen('plan-changed'),
  onSyncStatus: listen('sync-status'),
  onAiEvent: listen('ai-event'),
}

Object.defineProperty(window, 'buildlog', { value: Object.freeze(api) })

/* ------------------------------------------------------------------ what a Mac window needs from its page */

Object.defineProperty(navigator, 'clipboard', { value: { writeText: (text: string) => ask('copy', [text]) } })

// The window is dragged by its header. index.css marks it, and the controls inside that are not part of it.
const drags = (event: MouseEvent) => event.button === 0 && event.target instanceof Element && getComputedStyle(event.target).getPropertyValue('--window-drag').trim() === 'drag'
window.addEventListener('mousedown', (event) => {
  if (!drags(event)) return
  if (event.detail === 2) void ask('window-zoom', [])
  else if (event.detail === 1) void ask('window-drag', [])
})
// Rows have their own menus. The browser's, with "Reload" in it, has no place here.
window.addEventListener('contextmenu', (event) => event.preventDefault())
