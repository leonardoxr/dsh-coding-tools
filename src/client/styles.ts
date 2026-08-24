export const STYLE_ID = 'dsh-coding-tools-settings'

export const styles = `
.dct-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:12px;list-style:none;transition:border-color .16s,background .16s}
.dct-card:hover{border-color:var(--dsw-alias-label-dimmed)}
.dct-card[data-open=true]{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-label-dimmed)}
.dct-header{appearance:none;width:100%;font:inherit;color:inherit;text-align:left;cursor:pointer;background:transparent;border:0;border-radius:12px;align-items:center;gap:12px;padding:14px 16px;display:flex}
.dct-header:focus-visible,.dct-toggle:focus-visible,.dct-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dct-heading{display:flex;flex:1;min-width:0;flex-direction:column;gap:4px}
.dct-title{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:1.4}
.dct-description{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1.5}
.dct-pending{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}
.dct-chevron{width:16px;height:16px;color:var(--dsw-alias-label-tertiary);flex:none;transition:transform .16s}
.dct-card[data-open=true] .dct-chevron{transform:rotate(180deg)}
.dct-body{border-top:1px solid var(--dsw-alias-border-l2);margin:0 16px;padding:4px 0 8px}
.dct-notice{margin:8px 0 4px;padding:9px 11px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.dct-section{margin:14px 0 2px;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600;line-height:1.5;text-transform:uppercase;letter-spacing:.04em}
.dct-section-spaced{border-top:1px solid var(--dsw-alias-border-l2);padding-top:14px}
.dct-row{display:flex;align-items:center;gap:14px;padding:12px 0}
.dct-row+.dct-row{border-top:1px solid var(--dsw-alias-border-l2)}
.dct-copy{display:flex;flex:1;min-width:0;flex-direction:column;gap:2px}
.dct-label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}
.dct-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}
.dct-toggle{position:relative;display:inline-flex;width:38px;height:22px;flex:none;cursor:pointer;border:0;border-radius:999px;padding:2px;background:var(--dsw-alias-border-l2);transition:background .16s}
.dct-toggle[data-checked=true]{background:var(--dsw-alias-brand-primary)}
.dct-toggle:disabled{cursor:default;opacity:.45}
.dct-knob{display:block;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-bg-layer-3);box-shadow:0 1px 3px rgba(0,0,0,.2);transition:transform .16s}
.dct-toggle[data-checked=true] .dct-knob{transform:translateX(16px)}
.dct-status{color:var(--dsw-alias-label-tertiary);margin:12px 0;font-size:12px;line-height:1.5}
.dct-error{min-width:0;color:var(--dsw-alias-label-error);flex:1;margin:0;font-size:12px;line-height:1.5}
.dct-warning{margin:2px 0 12px;padding:9px 11px;border:1px solid var(--dsw-alias-label-error);border-radius:8px;color:var(--dsw-alias-label-error);font-size:12px;line-height:1.5}
.dct-footer{border-top:1px solid var(--dsw-alias-border-l2);display:flex;justify-content:flex-end;align-items:center;gap:8px;padding:12px 0 4px}
.dct-button{appearance:none;font:inherit;cursor:pointer;border:1px solid transparent;border-radius:8px;padding:5px 14px;font-size:13px;line-height:1.5}
.dct-discard{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:transparent}
.dct-save{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}
.dct-button:disabled{opacity:.4;cursor:default}
`
