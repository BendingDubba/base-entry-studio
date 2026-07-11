// VibeCAD offline demo — replays the "Desktop Lighthouse" build through the
// same chat / tool / kernel pipeline the real Claude agent uses. No network.

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function typeInto(fn, text, cps) {
  const step = Math.max(1, Math.round(cps / 30));
  for (let i = 0; i < text.length; i += step) {
    fn(text.slice(i, i + step));
    await wait(33);
  }
}

export async function runDemo(ctx) {
  const { ClaudeMessage, addUserMessage, executeTool, setWorking, codePanel, liveToolPreview, state, viewport } = ctx;

  const script = makeScript();
  setWorking(true);
  addUserMessage('Make me a desktop lighthouse, something I can keep by my computer');
  await wait(700);

  for (const turn of script) {
    const cm = new ClaudeMessage();
    let toolIndex = 0;
    for (const step of turn) {
      if (step.thinking) {
        cm.startThinking();
        await typeInto((t) => cm.appendThinking(t), step.thinking, 620);
        cm.endBlock();
        await wait(250);
      } else if (step.text) {
        cm.startText();
        await typeInto((t) => cm.appendText(t), step.text, 340);
        cm.endBlock();
        await wait(300);
      } else if (step.tool) {
        const idx = toolIndex++;
        cm.startTool(idx, step.tool);
        codePanel.setLive(true);
        // stream the tool input like partial JSON off the wire
        const json = JSON.stringify(step.input);
        const chunk = Math.max(8, Math.round(json.length / 90));
        for (let i = chunk; i < json.length + chunk; i += chunk) {
          liveToolPreview(step.tool, json.slice(0, i));
          await wait(24);
        }
        const r = await executeTool({ name: step.tool, input: step.input, id: `demo_${idx}` });
        cm.setToolStatus(idx, r.is_error ? 'error' : 'done');
        codePanel.setLive(false);
        await wait(500);
      }
    }
    cm.finish();
    await wait(600);
  }
  setWorking(false);
  viewport?.frame();
  state.manualDirty = true; // next real chat turn ships the code so Claude has context
}

// ---------------------------------------------------------------------------

function makeScript() {
  const write1 = `title("Desktop Lighthouse")

// -- proportions ----------------------------------------------------
const towerH = param("towerHeight", 62, 40, 90)
const baseR  = param("baseRadius", 24, 16, 34)
const botR   = param("towerBottomR", 15, 10, 22)
const topR   = param("towerTopR", 8.5, 6, 14)

// -- rocky round base ------------------------------------------------
const base = lathe([
  [0, 0], [baseR, 0], [baseR, 4],
  [baseR * 0.8, 7], [baseR * 0.72, 11], [0, 11],
])
add(base, { name: "base", color: [0.64, 0.62, 0.58] })

// -- tapered tower ----------------------------------------------------
const towerBase = 11
const tower = cone(botR, topR, towerH).translate(0, towerBase, 0)
add(tower, { name: "tower", color: [0.95, 0.93, 0.88] })`;

  const edit1Old = `const tower = cone(botR, topR, towerH).translate(0, towerBase, 0)
add(tower, { name: "tower", color: [0.95, 0.93, 0.88] })`;

  const edit1New = `const tower = cone(botR, topR, towerH).translate(0, towerBase, 0)
add(tower, { name: "tower", color: [0.95, 0.93, 0.88] })

// -- gallery deck, lantern room, dome ---------------------------------
const towerTop = towerBase + towerH
const gallery = cylinder(topR + 3.4, 2.6).translate(0, towerTop - 0.5, 0)
const lantern = cylinder(topR - 0.8, 9).translate(0, towerTop + 2, 0)
const dome    = sphere(topR + 1.6).scale(1, 0.78, 1).translate(0, towerTop + 11, 0)
const finial  = sphere(1.4).translate(0, towerTop + 11 + (topR + 1.6) * 0.78, 0)`;

  const edit2Old = `const finial  = sphere(1.4).translate(0, towerTop + 11 + (topR + 1.6) * 0.78, 0)`;

  const edit2New = `const finial  = sphere(1.4).translate(0, towerTop + 11 + (topR + 1.6) * 0.78, 0)
add(gallery, { name: "gallery", color: [0.25, 0.25, 0.27] })
add(lantern, { name: "lantern", color: [0.76, 0.78, 0.81] })
add(dome,    { name: "dome",    color: [0.82, 0.3, 0.26] })
add(finial,  { name: "finial",  color: [0.82, 0.3, 0.26] })`;

  const edit3Old = `// -- gallery deck, lantern room, dome ---------------------------------`;

  const edit3New = `// -- red signal bands (radius follows the taper) -----------------------
const bandT = 4
function bandAt(y) {
  const r = botR + (topR - botR) * ((y - towerBase) / towerH)
  return ring(r + 0.6, r - 2, bandT).translate(0, y, 0)
}
add(bandAt(towerBase + towerH * 0.30), { name: "bandLow",  color: [0.82, 0.3, 0.26] })
add(bandAt(towerBase + towerH * 0.62), { name: "bandHigh", color: [0.82, 0.3, 0.26] })

// -- gallery deck, lantern room, dome ---------------------------------`;

  return [
    [
      {
        thinking:
          'Build a lighthouse: tapered striped tower, gallery, lantern room, dome, base rock. Keep it simple: round base, tapered tower (cone), gallery deck disc, lantern room with a glazed drum, dome top. Two-three passes.',
      },
      {
        text:
          "A little lighthouse for the desk, I love it. I'm picturing a classic tapered tower on a rocky round base, a glazed lantern room up top with a domed cap, proportions tight enough to live next to a monitor. Building it now.",
      },
      { tool: 'write_model', input: { title: 'Desktop Lighthouse', code: write1 } },
      {
        thinking:
          "Good. Now the top: gallery deck, lantern room with a glazed drum, dome with finial, plus red stripe bands maybe. Add gallery + lantern + dome in one pass, then stripes as a detail pass. The tower's base is complete.",
      },
      { tool: 'edit_model', input: { old_str: edit1Old, new_str: edit1New } },
      {
        thinking: "The new parts built but weren't added to the assembly. Add them to the result.",
      },
      { tool: 'edit_model', input: { old_str: edit2Old, new_str: edit2New } },
      {
        thinking:
          'Looks great. All overlaps are intended seats. Add a detail pass: red stripes on the tower? A classic touch. Tapered tower means a ring of constant radius would float or sink unevenly. Easier: interpolate the radius at each band height and make slightly oversized rings (radius + 0.6) so they proudly ring the cone. Radius is linear along height, easy arithmetic. One detail pass with 2 red bands.',
      },
      {
        text: "That's a lighthouse. One more pass: red bands on the tower so it reads maritime from across the room.",
      },
      { tool: 'edit_model', input: { old_str: edit3Old, new_str: edit3New } },
      {
        thinking:
          'Now surfaces. The rock base wants a stone texture — procedural noise with a bump pass so it catches the light. And the lantern should glow warm, like the lamp is lit. Two material edits.',
      },
      { text: 'Last pass: stone on the rock, and a warm light burning in the lantern.' },
      {
        tool: 'edit_model',
        input: {
          old_str: 'add(base, { name: "base", color: [0.64, 0.62, 0.58] })',
          new_str: 'add(base, { name: "base", texture: noise("#928d83", "#6b665d", 9), bump: 0.5, roughness: 0.95 })',
        },
      },
      {
        tool: 'edit_model',
        input: {
          old_str: 'add(lantern, { name: "lantern", color: [0.76, 0.78, 0.81] })',
          new_str: 'add(lantern, { name: "lantern", color: "#fff3c4", emissive: "#ffc24d", glow: 1.6, roughness: 0.25 })',
        },
      },
      {
        text: 'Done — stone base, lit lantern, two signal bands. Drag the params if you want it taller or stockier, then export the GLB.',
      },
    ],
  ];
}
