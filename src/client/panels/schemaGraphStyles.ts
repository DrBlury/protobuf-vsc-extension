export const graphStyles = String.raw`
* {
  box-sizing: border-box;
}
[hidden] {
  display: none !important;
}
body {
  color-scheme: dark;
  --canvas: #0b1525;
  --grid: #23334a;
  --surface: #111f32;
  --raised: #17283f;
  --card: #132339;
  --border: #2d415d;
  --soft: #233752;
  --text: #edf5ff;
  --muted: #a6bad2;
  --subtle: #91a9c5;
  --message: #77b7ff;
  --service: #45dec4;
  --enum: #ffc371;
  --edge: #708fb1;
  --path: #ffd077;
  --button: #236dc4;
  --hover: #2e81d6;
  --shadow: #050b1480;
  --font: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
  --mono: var(--vscode-editor-font-family, 'SFMono-Regular', Menlo, Consolas, monospace);
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  margin: 0;
  padding: 0;
  font: 13px/1.45 var(--font);
  color: var(--text);
  background: var(--surface);
  overflow: hidden;
}
body.vscode-light,
body.vscode-high-contrast-light,
html.light body:not(.vscode-dark, .vscode-high-contrast) {
  color-scheme: light;
  --canvas: #f3f6fa;
  --grid: #d2deea;
  --surface: #fff;
  --raised: #edf3fa;
  --card: #fff;
  --border: #c4d2e3;
  --soft: #e2eaf4;
  --text: #142f52;
  --muted: #405d7c;
  --subtle: #506b86;
  --message: #165faf;
  --service: #007463;
  --enum: #9d5300;
  --edge: #6988ab;
  --path: #b46100;
  --button: #2069bb;
  --hover: #1759a7;
  --shadow: #23457226;
}
body.vscode-high-contrast,
body.vscode-high-contrast-light {
  --border: var(--vscode-contrastBorder, currentColor);
  --soft: var(--border);
  --edge: var(--text);
  --message: var(--vscode-focusBorder, var(--text));
  --service: var(--text);
  --enum: var(--text);
}
body.vscode-high-contrast {
  --canvas: #000;
  --grid: #222;
  --card: #000;
  --surface: #000;
  --text: #fff;
}
h1,
h2,
p {
  margin: 0;
}
button,
select,
input {
  font: inherit;
  color: inherit;
  min-width: 0;
}
button,
select {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 33px;
  border-radius: 7px;
  padding: 0 10px;
  white-space: nowrap;
  cursor: pointer;
  font-size: 12px;
  font-weight: 550;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
}
button {
  transition:
    background 0.12s,
    color 0.12s;
}
button:hover,
select:hover {
  color: var(--text);
  background: var(--soft);
}
button:disabled,
select:disabled {
  opacity: 0.48;
  cursor: default;
}
button:focus-visible,
select:focus-visible,
input[type='checkbox']:focus-visible,
.find:focus-within {
  outline: 2px solid var(--vscode-focusBorder, var(--message));
  outline-offset: 2px;
}
button[aria-pressed='true'],
button[aria-expanded='true'] {
  color: var(--message);
  background: color-mix(in srgb, var(--message) 14%, transparent);
}
#path-mode[aria-pressed='true'] {
  color: var(--path);
  background: color-mix(in srgb, var(--path) 13%, transparent);
}
button.primary {
  background: var(--button);
  color: white;
  padding-inline: 13px;
}
button.primary:hover {
  background: var(--hover);
}
button:has(> .icon:only-child) {
  width: 33px;
  padding: 0;
}
select {
  appearance: auto;
  color: var(--text);
  background: var(--raised);
  border-color: var(--border);
  padding-inline: 8px;
  text-overflow: ellipsis;
}
option {
  background: var(--surface);
  color: var(--text);
}
.icon {
  display: block;
  flex: none;
  width: 17px;
  height: 17px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
}
header,
nav,
footer,
.brand,
.find,
.actions,
.segment,
.legend,
.legend > span,
#search-actions,
#zoom,
.inspector-head,
.inspector-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}
header,
nav,
footer {
  flex: none;
  padding-inline: 21px;
}
header,
nav {
  border-bottom: 1px solid var(--border);
}
header {
  height: 69px;
  gap: 24px;
}
.brand {
  gap: 11px;
  white-space: nowrap;
}
h1 {
  font-size: 18px;
  font-weight: 650;
  letter-spacing: -0.4px;
}
.find {
  height: 36px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--canvas);
  padding: 0 8px 0 11px;
  width: clamp(264px, 31vw, 474px);
  color: var(--muted);
}
.find input {
  flex: 1;
  background: none;
  border: 0;
  outline: none;
  color: var(--text);
  padding: 0;
  width: 1px;
  font-size: 13px;
}
.find input::placeholder {
  color: var(--subtle);
}
.find input::-webkit-search-cancel-button {
  display: none;
}
kbd {
  font: 12px var(--mono);
  border: 1px solid var(--border);
  background: var(--surface);
  border-radius: 4px;
  padding: 1px 5px;
}
#matches {
  font-size: 11px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
#matches:empty {
  display: none;
}
#search-actions {
  gap: 0;
}
#search-actions button {
  width: 23px;
  height: 24px;
}
.actions {
  margin-left: auto;
}
#scope {
  max-width: 139px;
}
nav {
  height: 53px;
  gap: 5px;
}
nav > button {
  padding-inline: 9px;
}
.segment {
  padding: 2px;
  border-radius: 8px;
  background: var(--canvas);
  border: 1px solid var(--soft);
  gap: 2px;
  margin-right: 6px;
}
.segment button {
  height: 27px;
  border-radius: 5px;
}
#vertical svg {
  transform: rotate(90deg);
}
#filter-count {
  color: var(--message);
  font-size: 11px;
}
.legend {
  margin-left: auto;
  gap: 16px;
}
.legend > span {
  font-size: 12px;
  color: var(--muted);
  gap: 6px;
  white-space: nowrap;
}
.service {
  --kind: var(--service);
}
.message {
  --kind: var(--message);
}
.enum {
  --kind: var(--enum);
}
.legend b,
.kind {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  font: 600 11px var(--mono);
  width: 19px;
  height: 19px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--kind) 15%, transparent);
  color: var(--kind);
}
main {
  flex: 1;
  display: flex;
  position: relative;
  min-height: 0;
}
#viewport {
  flex: 1;
  position: relative;
  min-width: 0;
  overflow: hidden;
  background-color: var(--canvas);
  background-image: radial-gradient(var(--grid) 0.85px, transparent 1px);
  background-size: 18px 18px;
}
#graph {
  display: block;
  width: 100%;
  height: 100%;
  outline: none;
  cursor: grab;
}
#graph:focus-visible {
  outline: 2px solid var(--message);
  outline-offset: -3px;
}
#graph:active {
  cursor: grabbing;
}
.node {
  cursor: pointer;
  outline: none;
}
.node:hover .outline,
.node:focus-visible .outline {
  stroke: var(--kind);
  stroke-width: 2;
}
.node:focus-visible .halo {
  opacity: 0.42;
}
.node text,
.edge,
.frame {
  user-select: none;
  -webkit-user-select: none;
}
.node .outline,
.edge {
  transition: stroke 0.12s;
}
.node,
.edge {
  transition: opacity 0.15s;
}
.link-active {
  stroke-dasharray: 8 6;
  animation: flow 1.1s linear infinite;
}
@keyframes flow {
  to {
    stroke-dashoffset: -28;
  }
}
#zoom,
#trace-banner,
.popup {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 9px;
  box-shadow: 0 5px 16px var(--shadow);
  padding: 4px;
  gap: 1px;
}
#zoom {
  position: absolute;
  bottom: 15px;
  right: 16px;
}
#zoom button {
  height: 28px;
  font-variant-numeric: tabular-nums;
}
#zoom-level {
  width: 56px;
  font-size: 12px;
}
#fit {
  border-left: 1px solid var(--border);
  border-radius: 0 5px 5px 0;
}
#trace-banner {
  position: absolute;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  padding: 3px 4px 3px 15px;
  gap: 9px;
  border-color: var(--path);
  color: var(--path);
  font-size: 12px;
  max-width: 95%;
}
#trace-banner span {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
#empty {
  position: absolute;
  top: 46%;
  left: 50%;
  transform: translate(-50%, -50%);
  text-align: center;
  max-width: 360px;
  width: 90%;
}
#empty p {
  color: var(--muted);
  margin: 7px 0;
}
#empty button,
#reset-filters {
  color: var(--message);
}
footer {
  height: 34px;
  background: var(--surface);
  border-top: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--muted);
  justify-content: space-between;
}
#status {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#status.error {
  color: var(--enum);
}
#graph-hint {
  white-space: nowrap;
}
.popup {
  position: fixed;
  z-index: 5;
  width: 208px;
  max-width: calc(100vw - 20px);
  padding: 5px;
  max-height: calc(100vh - 20px);
  overflow: auto;
}
.popup > button {
  width: 100%;
  justify-content: space-between;
  color: var(--text);
  height: 34px;
}
.popup > button span {
  color: var(--muted);
  font-weight: 400;
}
#filter-menu {
  width: 255px;
  padding: 10px 15px 15px;
}
.inspector-head {
  justify-content: space-between;
}
#filter-menu label {
  display: block;
  color: var(--muted);
  font-size: 12px;
  margin-top: 12px;
}
#filter-menu select {
  width: 100%;
  display: block;
  margin-top: 4px;
}
#filter-menu .check {
  display: flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  color: var(--text);
}
.check input {
  margin: 0;
  width: 15px;
  height: 15px;
  accent-color: var(--button);
}
#inspector {
  display: flex;
  flex-direction: column;
  width: clamp(278px, 23vw, 338px);
  min-height: 0;
  border-left: 1px solid var(--border);
  background: var(--surface);
}
#inspector .inspector-head {
  padding: 10px 13px 0 18px;
}
.eyebrow,
.detail-title {
  font-size: 10.5px;
  letter-spacing: 1.05px;
  text-transform: uppercase;
  font-weight: 650;
  color: var(--muted);
}
#detail-content {
  flex: 1;
  overflow: auto;
  overflow-wrap: anywhere;
  padding: 4px 18px 15px;
}
#detail-content h2 {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  font-size: 19px;
  font-weight: 650;
  letter-spacing: -0.36px;
  line-height: 1.3;
}
#detail-content h2 .kind {
  height: 24px;
  width: 24px;
  font-size: 13px;
}
#detail-content p {
  color: var(--muted);
  font-family: var(--mono);
  font-size: 11px;
  margin: 6px 0;
  white-space: normal;
}
#detail-content .location {
  color: var(--kind);
  font-family: var(--font);
  font-size: 12px;
}
.detail-title {
  border-top: 1px solid var(--border);
  margin: 18px 0 7px;
  padding-top: 13px;
}
#detail-content button {
  border-radius: 6px;
  margin: 0 -6px;
  padding: 7px 6px;
  width: calc(100% + 12px);
  height: auto;
  justify-content: space-between;
  align-items: flex-start;
  text-align: left;
  white-space: normal;
  color: var(--text);
  gap: 8px;
}
#detail-content button > * {
  min-width: 0;
}
#detail-content .description {
  display: block;
  font-size: 11px;
  color: var(--muted);
  font-weight: 400;
  margin-top: 2px;
}
#detail-content .member {
  font-family: var(--mono);
  font-weight: 400;
}
.member .number {
  font-size: 11px;
  color: var(--subtle);
  min-width: 18px !important;
}
.member .label {
  flex: 1;
}
.member .value {
  color: var(--kind);
  font-size: 11px;
  text-align: right;
  max-width: 50%;
}
.inspector-controls {
  border-top: 1px solid var(--border);
  padding: 13px 15px;
}
.inspector-controls .primary {
  flex: 1;
}
.inspector-controls #copy-id {
  border: 1px solid var(--border);
}
#list-layout {
  display: none;
}
#outline {
  position: absolute;
  inset: 0;
  overflow: auto;
  background: var(--canvas);
  padding: 10px 12px;
  scroll-padding: 12px;
}
#outline.tracing {
  padding-top: 62px;
  scroll-padding-top: 62px;
}
#outline .detail-title {
  padding-top: 0;
  border: none;
  text-transform: none;
  font-family: var(--mono);
  letter-spacing: 0;
  font-size: 12px;
  overflow-wrap: anywhere;
}
#outline .detail-title:first-child {
  margin-top: 0;
}
#outline button {
  width: 100%;
  min-height: 53px;
  height: auto;
  border: 1px solid var(--border);
  background: var(--card);
  display: flex;
  text-align: left;
  justify-content: flex-start;
  padding: 7px 10px;
  white-space: normal;
  overflow-wrap: anywhere;
  gap: 10px;
  margin-bottom: 6px;
  color: var(--text);
  font-size: 13px;
}
#outline button:hover {
  background: var(--raised);
}
#outline .kind {
  height: 25px;
  width: 25px;
  font-size: 13px;
}
#outline .source {
  display: block;
  color: var(--muted);
  font: 11px/1.5 var(--mono);
  margin-top: 2px;
}
#outline button.marked {
  border-color: var(--kind);
  background: color-mix(in srgb, var(--kind) 10%, var(--card));
}
#outline button.traced {
  border-color: var(--path);
  background: color-mix(in srgb, var(--path) 12%, var(--card));
}
#outline button.current {
  box-shadow: inset 3px 0 var(--kind);
}
#outline .members {
  margin-left: auto;
  font-size: 11px;
  font-weight: 450;
  flex: none;
  color: var(--muted);
}
@media (max-width: 890px) {
  header,
  nav,
  footer {
    padding-inline: 13px;
  }
  header {
    gap: 13px;
  }
  .legend,
  #graph-hint {
    display: none;
  }
  #inspector {
    width: min(310px, calc(100% - 24px));
    position: absolute;
    z-index: 2;
    right: 8px;
    bottom: 8px;
    max-height: 94%;
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: 0 6px 30px var(--shadow);
  }
}
@media (max-width: 740px) {
  header {
    height: auto;
    min-height: 96px;
    flex-wrap: wrap;
    gap: 8px;
    padding-block: 9px;
  }
  .find {
    order: 3;
    flex: 0 0 100%;
    height: 33px;
  }
  h1 {
    font-size: 15px;
  }
  .brand {
    gap: 7px;
  }
  .brand svg {
    width: 24px;
    height: 24px;
  }
  nav {
    justify-content: space-between;
    gap: 2px;
    height: 46px;
  }
  nav > button {
    font-size: 11.5px;
    padding-inline: 6px;
    gap: 4px;
  }
  .actions {
    gap: 5px;
  }
}
@media (max-width: 575px) {
  #list-layout {
    display: inline-flex;
  }
  #toggle-group span,
  #filters span,
  #export span {
    display: none;
  }
  #export {
    padding-inline: 8px;
  }
  .actions button {
    height: 30px;
  }
  #scope {
    max-width: 110px;
    height: 30px;
    font-size: 11.5px;
    padding-inline: 4px;
  }
  .segment {
    margin: 0;
  }
  .segment button,
  .actions #refresh {
    width: 28px !important;
  }
  .find {
    gap: 4px;
  }
  #zoom {
    bottom: 10px;
    right: 10px;
  }
}
@media (max-width: 355px) {
  .brand svg,
  #path-mode span {
    display: none;
  }
  header,
  nav,
  footer {
    padding-inline: 7px;
  }
  header {
    gap: 4px;
  }
  #scope {
    max-width: 112px;
  }
  @media (max-width: 305px) {
    h1 {
      display: none;
    }
    .brand svg {
      display: block;
    }
  }
  h1 {
    font-size: 14px;
  }
}
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation: none !important;
    transition: none !important;
  }
}
body.vscode-reduce-motion * {
  animation: none !important;
  transition: none !important;
}
`;
