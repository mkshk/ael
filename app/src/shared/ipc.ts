// The IPC contract between the renderer and the main process, as zod schemas.
//
// The renderer is treated as untrusted: the main process validates every request
// against these schemas (arguments and the sender's origin) before running anything,
// and validates its own answers too, so the contract cannot drift silently.
// No schema here carries an engine token, and none ever should.
import { z } from 'zod';
import { BackupExportSchema, BackupRefSchema, BackupsInfoSchema, BackupSummarySchema } from './backups';
import { Invoke, type InvokeChannel } from './channels';
import {
  ApprovalSchema,
  CapabilitySchema,
  DecisionResultSchema,
  DecisionSchema,
  ModelsSchema,
  PolicySchema,
  ReplayReportSchema,
  RunDetailSchema,
  RunIdSchema,
  RunStatusSchema,
  RunSummarySchema,
  ToolSearchQuerySchema,
  ToolSearchSchema,
} from './views';
import {
  CheckResultSchema,
  CompileResultSchema,
  DocumentContentSchema,
  DocumentIdSchema,
  DraftSchema,
  EditorDocumentSchema,
  SourceSchema,
  StartedRunSchema,
  StartRunSchema,
} from './editor';
import { InstallRequestSchema, PlanSchema, ProgressSchema, ProposalSchema, ResetResultSchema, SetupViewSchema } from './setup';
import { AuthViewSchema, SitePageSchema } from './auth';
import { CloudInfoSchema, CloudKeySchema, CloudProviderSchema, CloudUseSchema } from './cloud';
import { SearchInfoSchema, SearchKeyProviderSchema, SearchKeySchema, SearchUseSchema } from './search';
import { AccountNameSchema, AccountSaveSchema, AccountsInfoSchema, FolderChoiceSchema, MailSettingsInputSchema } from './accounts';
import {
  CatalogAddSchema,
  ApiKeySaveSchema,
  IntegrationsInfoSchema,
  KeyNameSchema,
  McpCheckSchema,
  McpEffectsSchema,
  McpServerSaveSchema,
  ServerNameSchema,
} from './integrations';
import { AccountNameSchema as ConnectorAccountNameSchema, ConnectorPageSchema, ConnectorSaveSchema, ConnectorsInfoSchema, ConnectorTestSchema } from './connectors';
import { AutomationsInfoSchema, TriggerNameSchema, TriggerSaveSchema, TriggerSavedSchema, WorkflowFileSchema } from './automations';
import {
  KeyIdSchema,
  PackChooseSchema,
  PackGrantSchema,
  PackIdSchema,
  PackInspectionSchema,
  PackRunSchema,
  PackRunStartedSchema,
  PacksInfoSchema,
  PackTestResultsSchema,
  RowRefSchema,
  RowSaveSchema,
  TableNameSchema,
  TablePageRequestSchema,
  TablePageSchema,
  TableSummarySchema,
  TrustKeySchema,
} from './packs';
import {
  ToolNameSchema,
  ToolPlanSchema,
  ToolSavedSchema,
  ToolSaveSchema,
  ToolVersionRefSchema,
  ToolVersionSchema,
  ToolVersionsSchema,
} from './assistant';
import { LinkedInClientIdSchema, LinkedInInfoSchema } from './linkedin';
import {
  OfferPathsSchema,
  PickFilesSchema,
  PlanClarifySchema,
  PlanCloudSchema,
  PlanRefSchema,
  RunContinueSchema,
  RunRefSchema,
  ProcessRefSchema,
  TaskProcessSchema,
  LocalAddressSchema,
  TaskAnswerSchema,
  TaskAskSchema,
  TaskCreateSchema,
  TaskCredentialSchema,
  TaskEditSchema,
  TaskMessageSchema,
  TaskRequestSchema,
  TasksInfoSchema,
  TaskStartSchema,
  ThreadIdSchema,
  ThreadSchema,
} from './tasks';
import { ModuleIdSchema, ModuleInstallSchema, ModuleLicenceSchema, ModulesInfoSchema } from './modules';
import { UpdatesInfoSchema } from './updates';
import { ComputerInfoSchema, PermissionPaneSchema, RetentionSchema, ShotRequestSchema, StopKeySchema, ShotViewSchema } from './computer';
import { BarActionSchema, BarStateSchema, BrowserChoiceSchema, BrowsingInfoSchema, HandBackSchema } from './browsing';
import {
  CollectionNameSchema,
  MemoryDeleteSchema,
  MemoryEditSchema,
  MemoryExportedSchema,
  MemoryHitSchema,
  MemoryItemSchema,
  MemoryItemsRequestSchema,
  MemoryItemsSchema,
  MemorySearchSchema,
  MemoryViewSchema,
  WatchKeySchema,
} from './memory';
import {
  DocCreateSchema,
  DocExportedSchema,
  DocExportSchema,
  DocIdSchema,
  DocInfoSchema,
  DocListRequestSchema,
  DocRenameSchema,
  DocRunSchema,
  DocUndoneSchema,
  DocUndoSchema,
  DocUpdateSchema,
  DocWatchIdSchema,
} from './docs';
import {
  AgentCommandSchema,
  AgentInfoSchema,
  AgentRequestSchema,
  AgentTurnIdSchema,
  FolderPathSchema,
  PlacementSchema,
  PreviewActionSchema,
  PreviewAddressSchema,
  PreviewIdSchema,
  RuntimeIdSchema,
  RuntimesViewSchema,
  ThemeChoiceSchema,
  WorkspaceInfoSchema,
  WorkspaceServerSchema,
  WorkspaceTabSchema,
} from './workspace';

export const engineStates = ['stopped', 'starting', 'ready', 'restarting', 'failed', 'stopping'] as const;
export const EngineStateSchema = z.enum(engineStates);
export type EngineState = z.infer<typeof EngineStateSchema>;

export const EngineStatusSchema = z
  .object({
    state: EngineStateSchema,
    /** From the engine's ready line. */
    version: z.string().optional(),
    irVersion: z.string().optional(),
    pid: z.number().int().positive().optional(),
    /** Automatic restarts since the app started. */
    restarts: z.number().int().nonnegative(),
    /** Why the engine last stopped unexpectedly, in words a person can act on. */
    lastError: z.string().optional(),
    /** While restarting: when the next start attempt happens (milliseconds since the epoch). */
    retryAt: z.number().optional(),
  })
  .strict();
export type EngineStatus = z.infer<typeof EngineStatusSchema>;

export const AppInfoSchema = z
  .object({
    appVersion: z.string(),
    electronVersion: z.string(),
    chromeVersion: z.string(),
    platform: z.string(),
    arch: z.string(),
    packaged: z.boolean(),
    dataDir: z.string(),
    logsDir: z.string(),
    /** Whether this build carries its full third-party notices (packaged builds do). */
    notices: z.boolean(),
  })
  .strict();
export type AppInfo = z.infer<typeof AppInfoSchema>;

/**
 * Why an engine request did not succeed. `code` is stable: the engine's own error code
 * (engine/docs/SERVE.md, for example `args_changed`), or one of the app's:
 * - `engine_unavailable`: the engine is not running (yet);
 * - `presence_required`: a decision did not follow a click or key press in the app;
 * - `timeout`, `network`: the request did not complete;
 * - `bad_response`: the engine answered something the app does not understand.
 */
export const IpcErrorSchema = z
  .object({ code: z.string(), message: z.string(), status: z.number().int().optional() })
  .strict();
export type IpcError = z.infer<typeof IpcErrorSchema>;

/**
 * Engine-backed channels answer a result rather than throwing: Electron reduces an error
 * thrown in the main process to a message string, and the renderer needs the code.
 */
export function resultOf<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value }).strict(),
    z.object({ ok: z.literal(false), error: IpcErrorSchema }).strict(),
  ]);
}
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError };

const noArgs = z.tuple([]);
const runArgs = z.tuple([RunIdSchema]);
const docArgs = z.tuple([DocumentIdSchema]);

export const WatchIdSchema = z.string().regex(/^w[0-9]{1,12}$/);

/** Every invoke channel: its argument tuple and its result. */
export const invokeContract = {
  [Invoke.appInfo]: { args: noArgs, result: AppInfoSchema },
  [Invoke.openLogs]: { args: noArgs, result: z.void() },
  [Invoke.openDataFolder]: { args: noArgs, result: z.void() },
  [Invoke.openNotices]: { args: noArgs, result: z.void() },
  [Invoke.engineStatus]: { args: noArgs, result: EngineStatusSchema },
  [Invoke.engineRestart]: { args: noArgs, result: EngineStatusSchema },
  [Invoke.runsList]: { args: noArgs, result: resultOf(z.array(RunSummarySchema)) },
  [Invoke.runsGet]: { args: runArgs, result: resultOf(RunDetailSchema) },
  [Invoke.runsCancel]: { args: runArgs, result: resultOf(z.object({ status: RunStatusSchema }).strict()) },
  [Invoke.runsResume]: { args: runArgs, result: resultOf(z.object({ runId: RunIdSchema }).strict()) },
  [Invoke.runsReplay]: { args: runArgs, result: resultOf(ReplayReportSchema) },
  [Invoke.runsWatch]: { args: runArgs, result: resultOf(z.object({ watchId: WatchIdSchema }).strict()) },
  [Invoke.runsUnwatch]: { args: z.tuple([WatchIdSchema]), result: z.void() },
  [Invoke.approvalsList]: { args: noArgs, result: resultOf(z.array(ApprovalSchema)) },
  [Invoke.approvalsDecide]: { args: z.tuple([DecisionSchema]), result: resultOf(DecisionResultSchema) },
  [Invoke.capabilitiesList]: { args: noArgs, result: resultOf(z.array(CapabilitySchema)) },
  [Invoke.capabilitiesSearch]: { args: z.tuple([ToolSearchQuerySchema]), result: resultOf(ToolSearchSchema) },
  [Invoke.modelsList]: { args: noArgs, result: resultOf(ModelsSchema) },
  [Invoke.policyGet]: { args: noArgs, result: resultOf(PolicySchema) },
  [Invoke.runsStart]: { args: z.tuple([StartRunSchema]), result: resultOf(StartedRunSchema) },
  [Invoke.editorList]: { args: noArgs, result: resultOf(z.array(EditorDocumentSchema)) },
  [Invoke.editorNew]: { args: noArgs, result: resultOf(DocumentContentSchema) },
  // null: the person cancelled the dialog.
  [Invoke.editorOpen]: { args: noArgs, result: resultOf(DocumentContentSchema.nullable()) },
  [Invoke.editorRead]: { args: docArgs, result: resultOf(DocumentContentSchema) },
  [Invoke.editorDraft]: { args: z.tuple([DraftSchema]), result: resultOf(EditorDocumentSchema) },
  [Invoke.editorSave]: { args: z.tuple([DraftSchema]), result: resultOf(EditorDocumentSchema.nullable()) },
  [Invoke.editorSaveAs]: { args: z.tuple([DraftSchema]), result: resultOf(EditorDocumentSchema.nullable()) },
  [Invoke.editorClose]: { args: docArgs, result: resultOf(z.null()) },
  [Invoke.editorChooseWorkdir]: { args: docArgs, result: resultOf(EditorDocumentSchema.nullable()) },
  [Invoke.editorClearWorkdir]: { args: docArgs, result: resultOf(EditorDocumentSchema) },
  [Invoke.editorCheck]: { args: z.tuple([SourceSchema]), result: resultOf(CheckResultSchema) },
  [Invoke.editorCompile]: { args: z.tuple([SourceSchema]), result: resultOf(CompileResultSchema) },
  [Invoke.setupView]: { args: noArgs, result: resultOf(SetupViewSchema) },
  [Invoke.setupProposal]: { args: noArgs, result: resultOf(ProposalSchema) },
  [Invoke.setupPlan]: { args: z.tuple([InstallRequestSchema]), result: resultOf(PlanSchema) },
  // null: the person cancelled the dialog.
  [Invoke.setupChooseModelsDir]: { args: noArgs, result: resultOf(z.string().nullable()) },
  [Invoke.setupInstall]: { args: z.tuple([InstallRequestSchema]), result: resultOf(ProgressSchema) },
  [Invoke.setupPause]: { args: noArgs, result: resultOf(ProgressSchema) },
  [Invoke.setupResume]: { args: noArgs, result: resultOf(ProgressSchema) },
  [Invoke.setupCancel]: { args: noArgs, result: resultOf(ProgressSchema) },
  [Invoke.setupSkip]: { args: noArgs, result: resultOf(SetupViewSchema) },
  // Both need a click or key press in the app just before (docs/decisions/0004).
  [Invoke.setupApplyPolicy]: { args: noArgs, result: resultOf(SetupViewSchema) },
  [Invoke.setupReset]: { args: noArgs, result: resultOf(ResetResultSchema) },
  [Invoke.authView]: { args: noArgs, result: resultOf(AuthViewSchema) },
  // Validated in the main process (EmailSchema, OtpCodeSchema), which answers with a code the screen shows.
  [Invoke.authSendLink]: { args: z.tuple([z.string().max(320)]), result: resultOf(AuthViewSchema) },
  [Invoke.authVerifyCode]: { args: z.tuple([z.string().max(32)]), result: resultOf(AuthViewSchema) },
  [Invoke.authCancel]: { args: noArgs, result: resultOf(AuthViewSchema) },
  [Invoke.authCheck]: { args: noArgs, result: resultOf(AuthViewSchema) },
  [Invoke.authSignOut]: { args: noArgs, result: resultOf(AuthViewSchema) },
  // Needs a click or key press in the app just before (docs/decisions/0004).
  [Invoke.authDeleteAccount]: { args: noArgs, result: resultOf(AuthViewSchema) },
  [Invoke.authOpenSite]: { args: z.tuple([SitePageSchema]), result: resultOf(z.null()) },
  [Invoke.appSetTheme]: { args: z.tuple([ThemeChoiceSchema]), result: z.void() },
  [Invoke.workspaceInfo]: { args: noArgs, result: resultOf(WorkspaceInfoSchema) },
  // null: the person cancelled the dialog.
  [Invoke.workspaceOpenFolder]: { args: noArgs, result: resultOf(WorkspaceInfoSchema.nullable()) },
  // Only a folder from the recent list opens (main/workspace/manager.ts).
  [Invoke.workspaceOpenRecent]: { args: z.tuple([FolderPathSchema]), result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspaceForgetRecent]: { args: z.tuple([FolderPathSchema]), result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspaceClose]: { args: noArgs, result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspaceRestart]: { args: noArgs, result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspacePlace]: { args: z.tuple([PlacementSchema]), result: z.void() },
  [Invoke.workspaceSelect]: { args: z.tuple([WorkspaceTabSchema]), result: resultOf(WorkspaceInfoSchema) },
  // Previews show local addresses only (main/workspace/previews.ts checks them again).
  [Invoke.workspacePreviewOpen]: { args: z.tuple([PreviewAddressSchema]), result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspacePreviewNavigate]: { args: z.tuple([PreviewIdSchema, PreviewAddressSchema]), result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspacePreviewAction]: { args: z.tuple([PreviewIdSchema, PreviewActionSchema]), result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspacePreviewClose]: { args: z.tuple([PreviewIdSchema]), result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspaceServers]: { args: noArgs, result: resultOf(z.array(WorkspaceServerSchema)) },
  // Only a process that is one of the workspace's servers at that moment is stopped.
  [Invoke.workspaceStopServer]: { args: z.tuple([z.number().int().positive()]), result: resultOf(z.array(WorkspaceServerSchema)) },
  [Invoke.workspaceShowServerOutput]: { args: z.tuple([z.number().int().nonnegative()]), result: resultOf(WorkspaceInfoSchema) },
  [Invoke.workspaceRuntimes]: { args: z.tuple([z.boolean()]), result: resultOf(RuntimesViewSchema) },
  [Invoke.workspaceInstallRuntime]: { args: z.tuple([RuntimeIdSchema]), result: resultOf(RuntimesViewSchema) },
  [Invoke.workspaceCancelRuntime]: { args: z.tuple([RuntimeIdSchema]), result: resultOf(RuntimesViewSchema) },
  [Invoke.workspaceRemoveRuntime]: { args: z.tuple([RuntimeIdSchema]), result: resultOf(RuntimesViewSchema) },
  // Opens Git for Windows' download page in the system browser; the address is fixed in main.
  [Invoke.workspaceGetGit]: { args: noArgs, result: z.void() },
  // The coding agent (main/workspace/agent.ts). The two "allow" calls change the policy's
  // [workspace] section, so they need a click or key press in the app just before.
  [Invoke.workspaceAgent]: { args: noArgs, result: resultOf(AgentInfoSchema) },
  [Invoke.workspaceAgentSend]: { args: z.tuple([AgentRequestSchema]), result: resultOf(AgentInfoSchema) },
  [Invoke.workspaceAgentStop]: { args: z.tuple([AgentTurnIdSchema]), result: resultOf(AgentInfoSchema) },
  [Invoke.workspaceAgentClear]: { args: noArgs, result: resultOf(AgentInfoSchema) },
  [Invoke.workspaceAgentAllowFolder]: { args: noArgs, result: resultOf(AgentInfoSchema) },
  [Invoke.workspaceAgentAllowCommand]: { args: z.tuple([AgentCommandSchema]), result: resultOf(AgentInfoSchema) },
  [Invoke.cloudInfo]: { args: noArgs, result: resultOf(CloudInfoSchema) },
  [Invoke.cloudSetKey]: { args: z.tuple([CloudKeySchema]), result: resultOf(CloudInfoSchema) },
  [Invoke.cloudRemoveKey]: { args: z.tuple([CloudProviderSchema]), result: resultOf(CloudInfoSchema) },
  [Invoke.cloudUseRole]: { args: z.tuple([CloudUseSchema]), result: resultOf(CloudInfoSchema) },
  [Invoke.searchInfo]: { args: noArgs, result: resultOf(SearchInfoSchema) },
  [Invoke.searchSetKey]: { args: z.tuple([SearchKeySchema]), result: resultOf(SearchInfoSchema) },
  [Invoke.searchRemoveKey]: { args: z.tuple([SearchKeyProviderSchema]), result: resultOf(SearchInfoSchema) },
  [Invoke.searchUse]: { args: z.tuple([SearchUseSchema]), result: resultOf(SearchInfoSchema) },
  // Settings → Accounts and Email (main/accounts/manager.ts). Saving or removing an account, the mail
  // settings and taking an address off the suppression list change the policy or the list, and a sign-in
  // opens the browser, so they need a click or key press in the app just before. Passwords go in;
  // nothing secret comes back.
  [Invoke.accountsInfo]: { args: noArgs, result: resultOf(AccountsInfoSchema) },
  [Invoke.accountsSave]: { args: z.tuple([AccountSaveSchema]), result: resultOf(AccountsInfoSchema) },
  [Invoke.accountsRemove]: { args: z.tuple([AccountNameSchema]), result: resultOf(AccountsInfoSchema) },
  [Invoke.accountsSignIn]: { args: z.tuple([AccountNameSchema]), result: resultOf(AccountsInfoSchema) },
  [Invoke.accountsCancelSignIn]: { args: noArgs, result: resultOf(z.null()) },
  [Invoke.accountsSignOut]: { args: z.tuple([AccountNameSchema]), result: resultOf(AccountsInfoSchema) },
  // null: the person cancelled the folder dialog.
  [Invoke.accountsChooseFolder]: { args: z.tuple([FolderChoiceSchema]), result: resultOf(z.string().nullable()) },
  [Invoke.mailSettings]: { args: z.tuple([MailSettingsInputSchema]), result: resultOf(AccountsInfoSchema) },
  [Invoke.mailUnsuppress]: { args: z.tuple([z.string().min(3).max(254)]), result: resultOf(AccountsInfoSchema) },
  // The Memory screen (main/memory.ts). Adding and removing a watched folder change the policy's
  // [[memory.watch]] tables, so they need a click or key press in the app just before; the folder
  // comes from the system's folder dialog, never from the renderer.
  [Invoke.memoryView]: { args: noArgs, result: resultOf(MemoryViewSchema) },
  [Invoke.memoryItems]: { args: z.tuple([MemoryItemsRequestSchema]), result: resultOf(MemoryItemsSchema) },
  [Invoke.memorySearch]: { args: z.tuple([MemorySearchSchema]), result: resultOf(z.array(MemoryHitSchema)) },
  [Invoke.memoryEdit]: { args: z.tuple([MemoryEditSchema]), result: resultOf(MemoryItemSchema) },
  [Invoke.memoryDelete]: { args: z.tuple([MemoryDeleteSchema]), result: resultOf(z.number().int()) },
  [Invoke.memoryDrop]: { args: z.tuple([CollectionNameSchema]), result: resultOf(z.null()) },
  // null: the person cancelled the save dialog.
  [Invoke.memoryExport]: { args: z.tuple([CollectionNameSchema]), result: resultOf(MemoryExportedSchema.nullable()) },
  // null: the person cancelled the folder dialog.
  [Invoke.memoryAddWatch]: { args: noArgs, result: resultOf(MemoryViewSchema.nullable()) },
  [Invoke.memoryRemoveWatch]: { args: z.tuple([WatchKeySchema]), result: resultOf(MemoryViewSchema) },
  // The Documents screen (main/docs.ts). Deleting a document and undoing a task's edits need a click or key
  // press in the app just before. Files come from the system's dialogs, never from the renderer.
  [Invoke.docsList]: { args: z.tuple([DocListRequestSchema]), result: resultOf(z.array(DocInfoSchema)) },
  [Invoke.docsCreate]: { args: z.tuple([DocCreateSchema]), result: resultOf(DocInfoSchema) },
  [Invoke.docsRename]: { args: z.tuple([DocRenameSchema]), result: resultOf(DocInfoSchema) },
  [Invoke.docsDelete]: { args: z.tuple([DocIdSchema]), result: resultOf(z.null()) },
  // null: the person cancelled the open dialog.
  [Invoke.docsImport]: { args: noArgs, result: resultOf(DocInfoSchema.nullable()) },
  // null: the person cancelled the save dialog.
  [Invoke.docsExport]: { args: z.tuple([DocExportSchema]), result: resultOf(DocExportedSchema.nullable()) },
  [Invoke.docsHistory]: { args: z.tuple([DocIdSchema]), result: resultOf(z.array(DocRunSchema)) },
  [Invoke.docsUndo]: { args: z.tuple([DocUndoSchema]), result: resultOf(DocUndoneSchema) },
  [Invoke.docsUpdate]: { args: z.tuple([DocUpdateSchema]), result: resultOf(z.null()) },
  [Invoke.docsWatch]: { args: z.tuple([DocIdSchema]), result: resultOf(z.object({ watchId: DocWatchIdSchema }).strict()) },
  [Invoke.docsUnwatch]: { args: z.tuple([DocWatchIdSchema]), result: z.void() },
  // Computer use (main/computer/manager.ts). Stop needs no click first: it only takes permission away.
  // A shot is the part of a saved screenshot an approval shows; null when it has been deleted.
  [Invoke.computerInfo]: { args: noArgs, result: resultOf(ComputerInfoSchema) },
  [Invoke.computerStop]: { args: noArgs, result: resultOf(z.null()) },
  [Invoke.computerShot]: { args: z.tuple([ShotRequestSchema]), result: resultOf(ShotViewSchema.nullable()) },
  [Invoke.computerSetRetention]: { args: z.tuple([RetentionSchema]), result: resultOf(ComputerInfoSchema) },
  [Invoke.computerSetStopKey]: { args: z.tuple([StopKeySchema]), result: resultOf(ComputerInfoSchema) },
  [Invoke.computerOpenPermission]: { args: z.tuple([PermissionPaneSchema]), result: resultOf(z.null()) },
  [Invoke.computerAddModel]: { args: noArgs, result: resultOf(ProgressSchema) },
  // AEL's browser (main/browsing/manager.ts). Settings → Browser: the browser new task windows open in, and the
  // sites its profile keeps sign-ins for. Clearing only takes away. The bar's calls are taken only from the bar of
  // a task's window; Hand back answers the task's question, so it needs a click in that bar just before.
  [Invoke.browsingInfo]: { args: noArgs, result: resultOf(BrowsingInfoSchema) },
  [Invoke.browsingSetChoice]: { args: z.tuple([BrowserChoiceSchema]), result: resultOf(BrowsingInfoSchema) },
  [Invoke.browsingClearSite]: { args: z.tuple([z.string().min(1).max(260)]), result: resultOf(BrowsingInfoSchema) },
  [Invoke.browsingClearAll]: { args: noArgs, result: resultOf(BrowsingInfoSchema) },
  [Invoke.browsingClearProfile]: { args: z.tuple([z.enum(['chrome', 'edge'])]), result: resultOf(BrowsingInfoSchema) },
  [Invoke.browsingShow]: { args: z.tuple([z.string().min(1).max(64)]), result: resultOf(z.null()) },
  [Invoke.barState]: { args: noArgs, result: resultOf(BarStateSchema) },
  [Invoke.barTakeOver]: { args: noArgs, result: resultOf(z.null()) },
  [Invoke.barHandBack]: { args: z.tuple([HandBackSchema]), result: resultOf(z.null()) },
  [Invoke.barStop]: { args: noArgs, result: resultOf(z.null()) },
  [Invoke.barAction]: { args: z.tuple([BarActionSchema]), result: resultOf(z.null()) },
  // Settings → API keys and MCP servers (main/integrations/manager.ts). Every policy change, sync, install
  // and sign-in needs a click or key press in the app just before. Keys go in; nothing secret comes back.
  [Invoke.integrationsInfo]: { args: noArgs, result: resultOf(IntegrationsInfoSchema) },
  [Invoke.apiKeySave]: { args: z.tuple([ApiKeySaveSchema]), result: resultOf(IntegrationsInfoSchema) },
  [Invoke.apiKeyRemove]: { args: z.tuple([KeyNameSchema]), result: resultOf(IntegrationsInfoSchema) },
  [Invoke.mcpSave]: { args: z.tuple([McpServerSaveSchema]), result: resultOf(IntegrationsInfoSchema) },
  [Invoke.mcpRemove]: { args: z.tuple([ServerNameSchema]), result: resultOf(IntegrationsInfoSchema) },
  [Invoke.mcpEffects]: { args: z.tuple([McpEffectsSchema]), result: resultOf(IntegrationsInfoSchema) },
  [Invoke.mcpCheck]: { args: z.tuple([ServerNameSchema]), result: resultOf(McpCheckSchema) },
  [Invoke.mcpSync]: { args: z.tuple([ServerNameSchema]), result: resultOf(IntegrationsInfoSchema) },
  [Invoke.mcpAddFromCatalog]: { args: z.tuple([CatalogAddSchema]), result: resultOf(IntegrationsInfoSchema) },
  // null: the person cancelled the folder dialog.
  [Invoke.mcpChooseFolder]: { args: noArgs, result: resultOf(z.string().nullable()) },
  [Invoke.mcpSignIn]: { args: z.tuple([ServerNameSchema]), result: resultOf(IntegrationsInfoSchema) },
  [Invoke.mcpCancelSignIn]: { args: noArgs, result: resultOf(z.null()) },
  [Invoke.mcpSignOut]: { args: z.tuple([ServerNameSchema]), result: resultOf(IntegrationsInfoSchema) },
  // Settings → Connectors (main/integrations/connectors.ts): accounts at online services. Every change, test and
  // sign-in needs a click or key press just before; secrets go in, and only whether each is saved comes back.
  [Invoke.connectorsInfo]: { args: noArgs, result: resultOf(ConnectorsInfoSchema) },
  [Invoke.connectorSave]: { args: z.tuple([ConnectorSaveSchema]), result: resultOf(ConnectorsInfoSchema) },
  [Invoke.connectorRemove]: { args: z.tuple([ConnectorAccountNameSchema]), result: resultOf(ConnectorsInfoSchema) },
  [Invoke.connectorTest]: { args: z.tuple([ConnectorAccountNameSchema]), result: resultOf(ConnectorTestSchema) },
  [Invoke.connectorSignIn]: { args: z.tuple([ConnectorAccountNameSchema]), result: resultOf(ConnectorsInfoSchema) },
  [Invoke.connectorCancelSignIn]: { args: noArgs, result: resultOf(z.null()) },
  [Invoke.connectorOpen]: { args: z.tuple([z.string().regex(/^[a-z][a-z0-9_]{1,31}$/), ConnectorPageSchema]), result: resultOf(z.null()) },
  // The Automations screen (main/automations.ts). Saving, changing, removing, running now and pausing
  // need a click or key press just before. A new webhook's token comes back once, from the save.
  [Invoke.automationsInfo]: { args: noArgs, result: resultOf(AutomationsInfoSchema) },
  [Invoke.automationsInspect]: { args: z.tuple([z.string().min(1).max(4096)]), result: resultOf(WorkflowFileSchema) },
  [Invoke.automationsChooseWorkflow]: { args: noArgs, result: resultOf(z.string().nullable()) },
  [Invoke.automationsChooseFolder]: { args: noArgs, result: resultOf(z.string().nullable()) },
  [Invoke.automationsSave]: { args: z.tuple([z.object({ trigger: TriggerSaveSchema, newToken: z.boolean().optional() }).strict()]), result: resultOf(TriggerSavedSchema) },
  [Invoke.automationsRemove]: { args: z.tuple([TriggerNameSchema]), result: resultOf(AutomationsInfoSchema) },
  [Invoke.automationsUpdate]: {
    args: z.tuple([z.object({ name: TriggerNameSchema, on: z.boolean().optional(), confirm: z.boolean().optional() }).strict()]),
    result: resultOf(AutomationsInfoSchema),
  },
  [Invoke.automationsRunNow]: { args: z.tuple([TriggerNameSchema]), result: resultOf(z.object({ runId: z.string() }).strict()) },
  [Invoke.automationsPause]: { args: z.tuple([z.boolean()]), result: resultOf(AutomationsInfoSchema) },
  [Invoke.automationsOpenAtLogin]: { args: z.tuple([z.boolean()]), result: resultOf(AutomationsInfoSchema) },
  // Puts text on the clipboard (a LinkedIn draft to post by hand, a webhook address).
  [Invoke.appCopy]: { args: z.tuple([z.string().max(100_000)]), result: z.void() },
  // The Packs screen (main/packs/manager.ts). Install (with the grant), remove, trusting or removing a
  // publisher key and emptying a table need a click or key press just before. A pack file is named only
  // by an inspection the main process made; folders and files for a grant only by its own dialogs.
  [Invoke.packsInfo]: { args: noArgs, result: resultOf(PacksInfoSchema) },
  // null: the person cancelled the dialog.
  [Invoke.packsImport]: { args: noArgs, result: resultOf(PackInspectionSchema.nullable()) },
  [Invoke.packsInspectBuiltIn]: { args: z.tuple([PackIdSchema]), result: resultOf(PackInspectionSchema) },
  [Invoke.packsInspectInstalled]: { args: z.tuple([PackIdSchema]), result: resultOf(PackInspectionSchema) },
  // null: the person cancelled the dialog.
  [Invoke.packsChoose]: { args: z.tuple([PackChooseSchema]), result: resultOf(z.string().nullable()) },
  [Invoke.packsInstall]: { args: z.tuple([PackGrantSchema]), result: resultOf(PacksInfoSchema) },
  [Invoke.packsRemove]: { args: z.tuple([PackIdSchema]), result: resultOf(PacksInfoSchema) },
  [Invoke.packsTrustKey]: { args: z.tuple([TrustKeySchema]), result: resultOf(PackInspectionSchema) },
  [Invoke.packsUntrustKey]: { args: z.tuple([KeyIdSchema]), result: resultOf(PacksInfoSchema) },
  [Invoke.packsRun]: { args: z.tuple([PackRunSchema]), result: resultOf(PackRunStartedSchema) },
  [Invoke.packsTest]: { args: z.tuple([PackIdSchema]), result: resultOf(PackTestResultsSchema) },
  [Invoke.tablesList]: { args: noArgs, result: resultOf(z.array(TableSummarySchema)) },
  [Invoke.tablesPage]: { args: z.tuple([TablePageRequestSchema]), result: resultOf(TablePageSchema) },
  [Invoke.tablesSaveRow]: { args: z.tuple([RowSaveSchema]), result: resultOf(z.null()) },
  [Invoke.tablesDeleteRow]: { args: z.tuple([RowRefSchema]), result: resultOf(z.null()) },
  [Invoke.tablesDrop]: { args: z.tuple([TableNameSchema]), result: resultOf(z.null()) },
  // null: the person cancelled the save dialog; else where the CSV file went.
  [Invoke.tablesExport]: { args: z.tuple([TableNameSchema]), result: resultOf(z.string().nullable()) },
  // The Tasks screen (main/tasks.ts, decision 0022). Plans arrive as tasks:changed events. Starting a real
  // run, a message, a follow-up, an answer and a credential card need a click or a key press just before.
  [Invoke.tasksInfo]: { args: noArgs, result: resultOf(TasksInfoSchema) },
  [Invoke.tasksCreate]: { args: z.tuple([TaskCreateSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksRequest]: { args: z.tuple([TaskRequestSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksEdit]: { args: z.tuple([TaskEditSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksRedraft]: { args: z.tuple([PlanRefSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksStopDraft]: { args: z.tuple([PlanRefSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksSetCloud]: { args: z.tuple([PlanCloudSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksClarify]: { args: z.tuple([PlanClarifySchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksStart]: { args: z.tuple([TaskStartSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksMessage]: { args: z.tuple([TaskMessageSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksAsk]: { args: z.tuple([TaskAskSchema]), result: resultOf(ThreadSchema) },
  [Invoke.tasksAnswer]: { args: z.tuple([TaskAnswerSchema]), result: resultOf(z.object({ status: z.string(), resumed: z.boolean() }).strict()) },
  [Invoke.tasksCredential]: { args: z.tuple([TaskCredentialSchema]), result: resultOf(z.object({ status: z.string(), resumed: z.boolean() }).strict()) },
  [Invoke.tasksPause]: { args: z.tuple([RunRefSchema]), result: resultOf(z.null()) },
  [Invoke.tasksContinue]: { args: z.tuple([RunContinueSchema]), result: resultOf(z.null()) },
  [Invoke.tasksStop]: { args: z.tuple([RunRefSchema]), result: resultOf(z.null()) },
  // The processes a task started (dev servers): listed, their output, stopped; a local address opened in the browser.
  [Invoke.tasksProcesses]: { args: z.tuple([RunRefSchema]), result: resultOf(z.array(TaskProcessSchema)) },
  [Invoke.tasksProcessOutput]: { args: z.tuple([ProcessRefSchema]), result: resultOf(TaskProcessSchema) },
  [Invoke.tasksProcessStop]: { args: z.tuple([ProcessRefSchema]), result: resultOf(TaskProcessSchema) },
  [Invoke.tasksOpenLocal]: { args: z.tuple([LocalAddressSchema]), result: resultOf(z.null()) },
  // Native pickers and dropped files: the paths the main process will accept as attachments and answers.
  [Invoke.tasksPickFiles]: { args: z.tuple([PickFilesSchema]), result: resultOf(z.array(z.string())) },
  [Invoke.tasksPickFolder]: { args: noArgs, result: resultOf(z.string().nullable()) },
  [Invoke.tasksOffer]: { args: z.tuple([OfferPathsSchema]), result: resultOf(z.object({ files: z.array(z.string()), folders: z.array(z.string()) }).strict()) },
  [Invoke.tasksRemove]: { args: z.tuple([ThreadIdSchema]), result: resultOf(TasksInfoSchema) },
  [Invoke.tasksClear]: { args: noArgs, result: resultOf(TasksInfoSchema) },
  [Invoke.toolsPlan]: { args: z.tuple([ToolSaveSchema]), result: resultOf(ToolPlanSchema) },
  [Invoke.toolsSave]: { args: z.tuple([z.object({ tool: ToolSaveSchema, from: PlanRefSchema.optional() }).strict()]), result: resultOf(ToolSavedSchema) },
  [Invoke.toolsVersions]: { args: z.tuple([ToolNameSchema]), result: resultOf(ToolVersionsSchema) },
  [Invoke.toolsVersion]: { args: z.tuple([ToolVersionRefSchema]), result: resultOf(ToolVersionSchema) },
  [Invoke.toolsRestore]: { args: z.tuple([ToolVersionRefSchema]), result: resultOf(z.object({ name: z.string(), version: z.string() }).strict()) },
  // Settings → LinkedIn (main/accounts/linkedin.ts). Saving the client ID and signing in (it opens the
  // browser) need a click just before; signing out does not, since it only takes access away.
  [Invoke.linkedinInfo]: { args: noArgs, result: resultOf(LinkedInInfoSchema) },
  [Invoke.linkedinSetClient]: { args: z.tuple([LinkedInClientIdSchema]), result: resultOf(LinkedInInfoSchema) },
  [Invoke.linkedinSignIn]: { args: noArgs, result: resultOf(LinkedInInfoSchema) },
  [Invoke.linkedinCancelSignIn]: { args: noArgs, result: resultOf(z.null()) },
  [Invoke.linkedinSignOut]: { args: noArgs, result: resultOf(LinkedInInfoSchema) },
  // The Modules screen (main/modules/manager.ts). Installing, changing a module's models and removing it
  // need a click or a key press just before; progress arrives as modules:changed events.
  // modulesInfo's argument: true probes the machine again (a new GPU or driver).
  [Invoke.modulesInfo]: { args: z.tuple([z.boolean()]), result: resultOf(ModulesInfoSchema) },
  [Invoke.modulesInstall]: { args: z.tuple([ModuleInstallSchema]), result: resultOf(ModulesInfoSchema) },
  [Invoke.modulesRemove]: { args: z.tuple([ModuleIdSchema]), result: resultOf(ModulesInfoSchema) },
  [Invoke.modulesCancel]: { args: z.tuple([ModuleIdSchema]), result: resultOf(ModulesInfoSchema) },
  [Invoke.modulesStop]: { args: z.tuple([ModuleIdSchema]), result: resultOf(ModulesInfoSchema) },
  // Opens a licence page from the app's own manifests (never a URL the renderer names), after a click.
  [Invoke.modulesOpenLicence]: { args: z.tuple([ModuleLicenceSchema]), result: resultOf(z.null()) },
  // Settings → Updates (main/updates/manager.ts). Checking needs nothing; downloading, installing, opening
  // the release page and turning automatic checks on or off need a click or a key press just before.
  [Invoke.updatesInfo]: { args: noArgs, result: resultOf(UpdatesInfoSchema) },
  [Invoke.updatesCheck]: { args: noArgs, result: resultOf(UpdatesInfoSchema) },
  [Invoke.updatesSetAutomatic]: { args: z.tuple([z.boolean()]), result: resultOf(UpdatesInfoSchema) },
  [Invoke.updatesDownload]: { args: noArgs, result: resultOf(UpdatesInfoSchema) },
  [Invoke.updatesInstall]: { args: noArgs, result: resultOf(UpdatesInfoSchema) },
  // Opens the newer release's page on GitHub (built from its version, never a URL the renderer names).
  [Invoke.updatesOpenRelease]: { args: noArgs, result: resultOf(z.null()) },
  // Settings → Backups (main/data/backups.ts, docs/backups.md). Backing up and exporting need nothing more than
  // the dialog the person answers; a restore needs a click or a key press just before, and names a backup by
  // a ref: one in the list, or a file chosen in the open dialog. The renderer never names a path.
  [Invoke.backupsInfo]: { args: noArgs, result: resultOf(BackupsInfoSchema) },
  [Invoke.backupsNow]: { args: noArgs, result: resultOf(BackupsInfoSchema) },
  [Invoke.backupsExport]: { args: noArgs, result: resultOf(BackupExportSchema.nullable()) },
  [Invoke.backupsInspect]: { args: z.tuple([BackupRefSchema]), result: resultOf(BackupSummarySchema) },
  [Invoke.backupsChoose]: { args: noArgs, result: resultOf(BackupSummarySchema.nullable()) },
  [Invoke.backupsRestore]: { args: z.tuple([BackupRefSchema]), result: resultOf(BackupsInfoSchema) },
  [Invoke.backupsOpenFolder]: { args: noArgs, result: resultOf(z.null()) },
} as const satisfies Record<InvokeChannel, { args: z.ZodTuple; result: z.ZodType }>;

export type InvokeArgs<C extends InvokeChannel> = z.infer<(typeof invokeContract)[C]['args']>;
export type InvokeResult<C extends InvokeChannel> = z.infer<(typeof invokeContract)[C]['result']>;
