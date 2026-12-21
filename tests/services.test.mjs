import test from "node:test"
import assert from "node:assert/strict"

import { parseSystemctlShow } from "../src/services.mjs"

test("parseSystemctlShow 解析多服务块", () => {
  const text = `MainPID=11754
MemoryCurrent=188522496
CPUUsageNSec=539578216000
Id=magpie.service
ActiveState=active
SubState=running
UnitFileState=enabled

MainPID=0
MemoryCurrent=[not set]
CPUUsageNSec=0
Id=broken.service
ActiveState=failed
SubState=failed
UnitFileState=disabled
`
  const rows = parseSystemctlShow(text)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].Id, "magpie.service")
  assert.equal(rows[0].MemoryCurrent, "188522496")
  assert.equal(rows[1].Id, "broken.service")
  assert.equal(rows[1].ActiveState, "failed")
})
