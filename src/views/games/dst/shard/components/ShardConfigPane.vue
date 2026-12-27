<script setup lang="ts">
import type { FormInst, FormRules } from 'naive-ui'
import type { ShardId, ShardWorldgenPreset } from '@/api/modules/shard'
import type { WorldTemplateDto } from '@/api/modules/world-template'
import { computed } from 'vue'
import { keyboardTabProps } from '@/utils/keyboardTab'
import { NButton, NForm, NTabPane, NTabs } from 'naive-ui'
import ShardMapPanel from './ShardMapPanel.vue'
import ShardNetworkSection from './ShardNetworkSection.vue'
import ShardWorldRulesSection from './ShardWorldRulesSection.vue'
import ShardWorldgenSection from './ShardWorldgenSection.vue'
import WorldTemplateBar from './WorldTemplateBar.vue'
import { buildAppliedOverrides } from '../utils/worldTemplateApply'

defineOptions({
  name: 'ShardConfigPane',
})

export type ShardSubTab = 'rules' | 'worldgen' | 'network' | 'map'

export interface ShardFormState {
  serverPort: number
  steamAuthPort: number
  steamMasterPort: number
  worldgenPreset: ShardWorldgenPreset
}

const props = defineProps<{
  instanceId: string
  shard: ShardId
  shardFolder: 'Master' | 'Caves'
  subTab: ShardSubTab
  form: ShardFormState
  rules: FormRules
  labelPlacement: 'top' | 'left'
  labelWidth?: number | 'auto'
  isNarrowViewport: boolean
  configReadOnly: boolean
  worldRules: Record<string, string>
  worldgenConfig: Record<string, string>
  persistedOverrides?: Record<string, string>
  worldSeed: string
  worldGenerated?: boolean
  instanceRunning: boolean
  reading: boolean
  resetting: boolean
  busy: boolean
  seedPending: boolean
  allocatingPorts?: boolean
  canAllocatePorts?: boolean
  showMapTab?: boolean
  showPortHint?: boolean
}>()

const emit = defineEmits<{
  'update:subTab': [value: ShardSubTab]
  'update:worldRules': [value: Record<string, string>]
  'update:worldgenConfig': [value: Record<string, string>]
  'update:worldgenPreset': [value: string]
  'update:worldSeed': [value: string]
  'update:serverPort': [value: number]
  'update:steamAuthPort': [value: number]
  'update:steamMasterPort': [value: number]
  readSeed: []
  resetSeed: []
  allocatePorts: []
}>()

const formRef = ref<FormInst | null>(null)
const isMapSubTab = computed(() => props.subTab === 'map')

function handleApplyTemplate(payload: { template: WorldTemplateDto, includeWorldgen: boolean }) {
  const nextRules = buildAppliedOverrides(
    props.shard,
    'rules',
    payload.template.ruleOverrides,
    props.worldRules,
    props.persistedOverrides,
  )
  emit('update:worldRules', nextRules)
  if (payload.includeWorldgen && !props.worldGenerated) {
    emit('update:worldgenPreset', payload.template.worldgenPreset)
    const nextWorldgen = buildAppliedOverrides(
      props.shard,
      'worldgen',
      payload.template.worldgenOverrides,
      props.worldgenConfig,
      props.persistedOverrides,
    )
    emit('update:worldgenConfig', nextWorldgen)
  }
}

function validate() {
  return formRef.value?.validate()
}

defineExpose({
  validate,
})
</script>

<template>
  <NForm
    ref="formRef"
    :model="props.form"
    :rules="props.rules"
    :label-placement="props.labelPlacement"
    :label-width="props.labelWidth"
    :disabled="props.configReadOnly"
    :class="isMapSubTab ? 'xl:flex xl:min-h-0 xl:flex-1 xl:flex-col' : ''"
  >
    <WorldTemplateBar
      v-if="props.subTab === 'rules' || props.subTab === 'worldgen'"
      :shard="props.shard"
      :worldgen-preset="props.form.worldgenPreset"
      :world-rules="props.worldRules"
      :worldgen-config="props.worldgenConfig"
      :world-generated="props.worldGenerated"
      :disabled="props.configReadOnly"
      @apply-template="handleApplyTemplate"
    />
    <NTabs
      :value="props.subTab"
      type="line"
      :placement="props.isNarrowViewport ? 'top' : 'left'"
      size="small"
      display-directive="show"
      :class="['world-settings-tabs mt-2', isMapSubTab ? 'xl:min-h-0 xl:flex-1' : '']"
      @update:value="emit('update:subTab', $event as ShardSubTab)"
    >
      <NTabPane :tab-props="keyboardTabProps(props.subTab === 'rules')" name="rules" tab="世界规则">
        <p v-if="props.worldGenerated" class="mt-2 mb-4 text-sm text-muted-foreground">
          改动用于下次生成地图，现有存档不变。
        </p>
        <ShardWorldRulesSection
          :model-value="props.worldRules"
          :shard="props.shard"
          :shard-folder="props.shardFolder"
          :disabled="props.configReadOnly"
          @update:model-value="emit('update:worldRules', $event)"
        />
      </NTabPane>

      <NTabPane :tab-props="keyboardTabProps(props.subTab === 'worldgen')" name="worldgen" tab="世界生成">
        <ShardWorldgenSection
          :key="`${props.shard}-${props.instanceId}`"
          :model-value="props.form.worldgenPreset"
          :worldgen-config="props.worldgenConfig"
          :world-seed="props.worldSeed"
          :shard="props.shard"
          :shard-folder="props.shardFolder"
          :instance-running="props.instanceRunning"
          :reading="props.reading"
          :resetting="props.resetting"
          :busy="props.busy"
          :seed-pending="props.seedPending"
          :world-generated="props.worldGenerated"
          @update:model-value="emit('update:worldgenPreset', $event)"
          @update:worldgen-config="emit('update:worldgenConfig', $event)"
          @update:world-seed="emit('update:worldSeed', $event)"
          @read="emit('readSeed')"
          @reset="emit('resetSeed')"
        />
      </NTabPane>

      <NTabPane v-if="props.showMapTab" :tab-props="keyboardTabProps(props.subTab === 'map')" name="map" tab="地形图" :class="isMapSubTab ? 'xl:flex xl:min-h-0 xl:min-w-0 xl:flex-1 xl:flex-col' : ''">
        <ShardMapPanel
          v-if="props.instanceId"
          :instance-id="props.instanceId"
          :shard="props.shard"
        />
      </NTabPane>

      <NTabPane :tab-props="keyboardTabProps(props.subTab === 'network')" name="network" tab="网络">
        <div v-if="props.shard === 'master'" class="flex flex-wrap items-center gap-2 mb-4">
          <NButton
            v-if="props.canAllocatePorts"
            size="small"
            :loading="props.allocatingPorts"
            :disabled="props.busy"
            @click="emit('allocatePorts')"
          >
            自动分配端口
          </NButton>
          <span class="text-sm text-muted-foreground">
            为地上和洞穴分配可用端口，分别保存后生效。运行中需重启。
          </span>
        </div>
        <ShardNetworkSection
          :server-port="props.form.serverPort"
          :steam-auth-port="props.form.steamAuthPort"
          :steam-master-port="props.form.steamMasterPort"
          :shard-folder="props.shardFolder"
          :show-port-hint="props.showPortHint"
          @update:server-port="emit('update:serverPort', $event)"
          @update:steam-auth-port="emit('update:steamAuthPort', $event)"
          @update:steam-master-port="emit('update:steamMasterPort', $event)"
        />
      </NTabPane>
    </NTabs>
  </NForm>
</template>
