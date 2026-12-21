// Public packages do not carry a path or load a sibling binding.json.
// The library belongs to the current system user and outlives this plugin.
export {personalWorkspace as boundWorkspace} from './src/personal-workspace.mjs';
