<script setup lang="ts">
import { computed } from 'vue'
import { resolveDstMapIcon } from '../map/dstMapIcons'

const props = withDefaults(defineProps<{
  iconKey: string
  prefab?: string
  /** standalone=true 时输出完整 <svg>（供图例/气泡使用）；false 时仅输出 <g>（内嵌地图主 SVG） */
  standalone?: boolean
  size?: number
}>(), {
  standalone: true,
  size: 18,
})

const icon = computed(() => resolveDstMapIcon(props.iconKey, props.prefab))
</script>

<template>
  <svg
    v-if="standalone"
    :width="size"
    :height="size"
    viewBox="-14 -14 28 28"
    aria-hidden="true"
    class="shrink-0 overflow-visible"
  >
    <g stroke-linejoin="round" stroke-linecap="round">
      <component
        :is="el.tag"
        v-for="(el, index) in icon.elements"
        :key="index"
        v-bind="{
          d: el.tag === 'path' ? el.d : undefined,
          cx: el.tag === 'circle' || el.tag === 'ellipse' ? el.cx : undefined,
          cy: el.tag === 'circle' || el.tag === 'ellipse' ? el.cy : undefined,
          r: el.tag === 'circle' ? el.r : undefined,
          rx: el.tag === 'ellipse' || el.tag === 'rect' ? el.rx : undefined,
          ry: el.tag === 'ellipse' ? el.ry : undefined,
          points: el.tag === 'polygon' ? el.points : undefined,
          x: el.tag === 'rect' ? el.x : undefined,
          y: el.tag === 'rect' ? el.y : undefined,
          width: el.tag === 'rect' ? el.width : undefined,
          height: el.tag === 'rect' ? el.height : undefined,
          transform: el.tag === 'ellipse' ? el.transform : undefined,
          fill: el.fill,
          stroke: el.stroke,
          'stroke-width': el.strokeWidth,
        }"
      />
    </g>
  </svg>
  <g v-else stroke-linejoin="round" stroke-linecap="round">
    <component
      :is="el.tag"
      v-for="(el, index) in icon.elements"
      :key="index"
      v-bind="{
        d: el.tag === 'path' ? el.d : undefined,
        cx: el.tag === 'circle' || el.tag === 'ellipse' ? el.cx : undefined,
        cy: el.tag === 'circle' || el.tag === 'ellipse' ? el.cy : undefined,
        r: el.tag === 'circle' ? el.r : undefined,
        rx: el.tag === 'ellipse' || el.tag === 'rect' ? el.rx : undefined,
        ry: el.tag === 'ellipse' ? el.ry : undefined,
        points: el.tag === 'polygon' ? el.points : undefined,
        x: el.tag === 'rect' ? el.x : undefined,
        y: el.tag === 'rect' ? el.y : undefined,
        width: el.tag === 'rect' ? el.width : undefined,
        height: el.tag === 'rect' ? el.height : undefined,
        transform: el.tag === 'ellipse' ? el.transform : undefined,
        fill: el.fill,
        stroke: el.stroke,
        'stroke-width': el.strokeWidth,
      }"
    />
  </g>
</template>
