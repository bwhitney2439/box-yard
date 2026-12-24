// The config the evals run Box Yard on: mock mode in a fresh temp folder, the fake agent CLIs, every limit and
// background chore off, no keys. Formerly test/helpers.ts testConfig, kept here since the repo commits no tests.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { config as baseConfig, type Config } from "../../server/config.js"

const fake = (name: string) => `${process.execPath} ${path.resolve(`scripts/${name}.mjs`)}`

export function evalConfig(overrides: Partial<Config> = {}): Config {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "box-yard-eval-")))
  return {
    ...baseConfig,
    dataDir,
    localDir: path.join(dataDir, "local-workspaces"),
    defaultRunner: null,
    host: "127.0.0.1",
    password: "",
    publicUrl: "",
    trustedOrigins: [],
    allowOpen: false,
    provider: "local",
    upstashBoxApiKey: "",
    redisUrl: "",
    redisToken: "",
    claudeOauthToken: "",
    anthropicApiKey: "",
    codexAuthJson: "",
    codexAuthFile: "",
    codexApiKey: "",
    cursorApiKey: "",
    opencodeAuthJson: "",
    githubToken: "",
    vastApiKey: "",
    daytonaApiKey: "",
    elevenlabsApiKey: "",
    openaiApiKey: "",
    ttsProvider: "",
    claudeBin: fake("fake-claude"),
    codexBin: fake("fake-codex"),
    cursorBin: fake("fake-cursor"),
    opencodeBin: fake("fake-opencode"),
    mock: true,
    maxBoxes: 2,
    slotsPerBox: 2,
    maxResidentPerBox: 12,
    boxIdleDeleteMinutes: 0,
    pollMs: 150,
    orchestratorAutoWake: false,
    archiveWorkspaces: true,
    selfBoxId: "",
    diskMinFreeMb: 0,
    memoryMaxUsedPercent: 0,
    memoryMinFreeMb: 0,
    loadMaxPerCpu: 0,
    localFoldersKept: 0,
    localBuildCleanup: false,
    localDiskMinFreeGb: 0,
    ...overrides,
  }
}
