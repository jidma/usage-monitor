<script setup lang="ts">
import UsageMonitorPanel from './components/UsageMonitorPanel.vue';
</script>
<template><main><UsageMonitorPanel server-id="standalone" layout="page" /></main></template>
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body, #app { height: 100%; }
body { font-family: 'Segoe UI', sans-serif; background: #0d1117; color: #e0e0e0; }
main { min-height: 100%; }
</style>
