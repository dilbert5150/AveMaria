ENTRY(audio_sample)
MEMORY {
    code (rx) : ORIGIN = 0x24000, LENGTH = 0xc000
    state (rw) : ORIGIN = 0x30000, LENGTH = 0x8000
}
SECTIONS {
    .text : { *(.text*) *(.rodata*) . = ALIGN(16); } > code
    .bss (NOLOAD) : { *(.bss*) *(COMMON) . = ALIGN(16); } > state
    /DISCARD/ : { *(.ARM.exidx*) *(.ARM.extab*) *(.comment) }
}
