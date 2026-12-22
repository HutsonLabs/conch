// The answer to a send's question (register.tsx): the reasons a prompt may
// not be typed now.
export type ChatWhy = 'dialog' | 'draft' | 'shell' | 'question' | 'elsewhere'

// conch-chat keeps nothing in `$.state`: the conversation is the engine's own
// (`$.session.messages`), and what a chat view was sent is this process's.
declare module 'claude-code' {
  interface PluginState {
    'conch-chat': Record<never, never>
  }
}
