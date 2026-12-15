// src/agent.ts
/**
* Pod agent 预设里的一行：在 agent 作用域里注册人设段落，遮蔽部署级人设。
* 人设按会话动态取：每次组装提示词时，根据会话 id 找到所属 bot，取它的人设。
* 和 dsh-persona 一样只能挂在预设里；挂到全局会和提示词注册表自己的人设段落撞名。
*/
const name = "pod-agent";
const inject = ["systemPrompt", "pod"];
/** dsh-system-prompt 里部署级人设段落的名字。 */
const PERSONA_PREFIX_SECTION = "deployment:persona-prefix";
const PERSONA_SUFFIX_SECTION = "deployment:persona-suffix";
function apply(ctx) {
	ctx.effect(() => ctx.systemPrompt.section({
		name: PERSONA_PREFIX_SECTION,
		order: ctx.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX"),
		interpolate: false,
		text: (context) => ctx.pod.personaForSession(context.agent?.session.id)
	}), "pod: persona");
	ctx.effect(() => ctx.systemPrompt.section({
		name: PERSONA_SUFFIX_SECTION,
		order: ctx.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_SUFFIX"),
		text: ""
	}), "pod: persona suffix");
}
export { apply, inject, name };
