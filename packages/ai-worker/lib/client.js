window.__ModuleLoader__.load({
	id: "dsh-ai-worker",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		'use strict'
		
		// dsh-ai-worker browser half.
		// The unified workbench lives in pod-ui (side bar「AI Worker」→ 流水线 / 看板 / 团队).
		// This plugin now only provides the host-side services (team template, requirement
		// intake, pipeline/task-tree RPC, task runtime); it registers NO separate menu so the
		// sidebar shows a single「AI Worker」entry instead of three.
		
		function apply(_ctx) {
		  // intentionally empty: UI is composed by pod-ui's PipelineView / BoardView
		}
		
		module.exports = { apply }
		
		return module.exports;
	}
})
