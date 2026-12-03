<script setup lang="ts">
import { ref } from 'vue';
import { Card, CardList, useCards } from '@acme/cards';
import Legacy from '@acme/cards/Legacy.vue';

const { items, add } = useCards();
const dialog = ref<InstanceType<typeof Card> | null>(null);
function open() {
  dialog.value?.focus();
  dialog.value?.reset();
}
const extra = { id: 1 };
</script>

<template>
  <Card ref="dialog" title="Hello" :item-id="3" v-model="items" v-model:open="isOpen" @select="add" @update-size="open">
    <template #header="{ title, level }">{{ title }} {{ level }}</template>
    <template #footer>footer</template>
  </Card>
  <card-list v-bind="extra" v-on="handlers">plain content</card-list>
  <Legacy :[dynamic]="1">
    <template v-slot:[slotName]>x</template>
  </Legacy>
</template>
