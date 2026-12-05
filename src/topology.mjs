import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = join(here, '..')
export const DATA_DIR = join(REPO_ROOT, 'data')

export async function loadJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

export async function loadSite(dataDir = DATA_DIR) {
  const site = await loadJson(join(dataDir, 'site.json'))
  const calibration = await loadJson(join(dataDir, 'calibration.json')).catch(() => ({}))
  return new Topology(site, calibration)
}

/**
 * 场地拓扑与换算校准的只读视图。
 * 管段关系：fan -> 公共段（duct-public，sharedBranch=a+b）-> 分叉 -> 支管 a/b/c -> 户内盒。
 * u13 同时挂在 a、b 两支上（分叉口附近的共用住户/公共盒），因此两轮都可能用到它。
 */
export class Topology {
  constructor(site, calibration = {}) {
    this.site = site
    this.calibration = calibration
    this.devices = new Map(site.devices.map(d => [d.id, d]))
    this.branches = site.branches ?? {}
    this.branchOfDevice = new Map()
    for (const [branch, ids] of Object.entries(this.branches)) {
      for (const id of ids) {
        if (!this.branchOfDevice.has(id)) this.branchOfDevice.set(id, [])
        this.branchOfDevice.get(id).push(branch)
      }
    }
    this.valveByBranch = calibration.valveDirectionByBranch ?? { a: 1, b: 2, c: 3 }
    this.pressureRaw = calibration.pressureRaw ?? {}
    this.pressurePublic = calibration.pressurePublic ?? {}
    this.rawAccess = calibration.rawAccess ?? {}
    this.constants = {
      normalFanLevel: site.normalFanLevel ?? 2,
      trialLevels: site.trialLevels ?? [3, 4],
      maxTrialSeconds: site.maxTrialSeconds ?? 18,
      fanResponseSeconds: site.adjustment?.fanResponseSeconds ?? [2, 5],
      rawRetentionSeconds: site.adjustment?.rawRetentionSeconds ?? 60,
      minimumParticipants: site.publicProof?.minimumParticipants ?? 3,
      queriesPerShift: site.publicProof?.queriesPerShift ?? 4,
    }
    this.propagation = site.propagationSeconds ?? {}
    this.participantWindows = site.participantWindows ?? {}
    this.publicProbe = site.publicProbe ?? 'duct-public'
    this.sharedBranch = site.sharedBranch ?? 'a+b'
  }

  device(id) {
    const d = this.devices.get(id)
    if (!d) throw new Error(`场地表中没有设备 ${id}`)
    return d
  }

  hasDevice(id) {
    return this.devices.has(id)
  }

  branchesOf(deviceId) {
    return this.branchOfDevice.get(deviceId) ?? []
  }

  devicesOnBranch(branch) {
    return this.branches[branch] ?? []
  }

  /** 区域（支管列表）内的去重设备集合；合并区域时 u13 只算一户。 */
  devicesInRegion(branches) {
    const set = new Set()
    for (const branch of branches) {
      for (const id of this.devicesOnBranch(branch)) set.add(id)
    }
    return [...set]
  }

  propagationFor(branch) {
    return this.propagation[branch] ?? [0, 0]
  }

  participantWindow(deviceId) {
    return this.participantWindows[deviceId] ?? null
  }

  valveForBranch(branch) {
    return this.valveByBranch[branch]
  }

  branchForValve(valve) {
    for (const [branch, code] of Object.entries(this.valveByBranch)) {
      if (code === valve) return branch
    }
    return null
  }

  designatedTechnician(deviceId) {
    return this.rawAccess[deviceId]?.designatedTechnician ?? null
  }

  /** 旧款盒差压原码 -> 校准后的 Pa（含方向校准）。 */
  convertRawPressure(deviceId, raw) {
    const cal = this.pressureRaw[deviceId]
    if (!cal) return { pa: Number(raw), calibrated: false }
    const pa = (Number(raw) * cal.scalePaPerRaw + (cal.offsetPa ?? 0)) * (cal.directionSign ?? 1)
    return { pa: Math.round(pa * 100) / 100, calibrated: true, tolerancePa: cal.calibrationTolerancePa ?? 0 }
  }
}
