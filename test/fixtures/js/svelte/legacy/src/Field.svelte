<script>
  export let name;
  export let value = '';
  let internal = 1;
  export { internal as hint };
</script>

<label>{name}<input {...$$restProps} bind:value /><slot name="label" text={name} /></label>
