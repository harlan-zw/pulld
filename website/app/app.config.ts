export default defineAppConfig({
  ui: {
    colors: {
      primary: 'amber',
      neutral: 'stone',
      success: 'emerald',
      error: 'red',
    },
    button: {
      slots: {
        base: 'font-bold tracking-tight transition-transform duration-150 cursor-pointer',
      },
      defaultVariants: {
        variant: 'solid',
        size: 'md',
      },
    },
    accordion: {
      slots: {
        trigger: 'min-h-14 py-4 text-base font-bold text-ink hover:text-vermilion-aa cursor-pointer transition-colors',
        body: 'pb-4 pr-8 text-sm leading-relaxed text-ink-muted',
      },
    },
  },
})
