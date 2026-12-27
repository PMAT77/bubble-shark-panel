<script setup lang="ts">
import logoImage from '@/assets/images/logo.png'

defineOptions({
  name: 'AiBrandIcon',
})
</script>

<template>
  <span
    class="ai-brand-icon inline-block shrink-0"
    :style="{ '--ai-brand-mask': `url(${logoImage})` }"
    aria-hidden="true"
  />
</template>

<style scoped>
.ai-brand-icon {
  background-color: currentColor;
  -webkit-mask-image: var(--ai-brand-mask);
  mask-image: var(--ai-brand-mask);
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-size: contain;
  mask-size: contain;
}
</style>
