import { loadSets } from "../sets.js";
import { listLibrarySkills } from "../library.js";
import { ADAPTED_HARNESSES } from "../core/adapters/index.js";
import { listSuitNames } from "../core/suits.js";

/**
 * Generate and print shell completion scripts for bash or zsh.
 * Supports --list-sets and --list-skills hidden modes for dynamic completion at runtime.
 */
export function runCompletion(shell: string, mode?: string): number {
  if (mode === "--list-sets") {
    // Plain newline-separated set names for completion script to consume
    const sets = loadSets();
    for (const setName of Object.keys(sets).sort()) {
      console.log(setName);
    }
    return 0;
  }

  if (mode === "--list-suits") {
    // Suit names (suits/<name>/suit.yaml) for run and review
    for (const name of listSuitNames()) console.log(name);
    return 0;
  }

  if (mode === "--list-skills") {
    // Plain newline-separated skill names for completion script to consume
    const skills = listLibrarySkills();
    for (const skill of skills) {
      console.log(skill.name);
    }
    return 0;
  }

  // Generate completion script for the requested shell
  if (shell === "bash") {
    console.log(bashCompletion());
  } else if (shell === "zsh") {
    console.log(zshCompletion());
  } else {
    console.error(`Unknown shell: ${shell}. Supported: bash, zsh`);
    return 2;
  }
  return 0;
}

function bashCompletion(): string {
  return `# bash completion for suit
# Installation: Add this to ~/.bashrc or ~/.bash_profile:
#   eval "$(suit completion bash)"

_suit_completion() {
  local cur prev words cword
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  words=("\${COMP_WORDS[@]}")
  cword=\${COMP_CWORD}

  local commands="new import show list library info note describe edit rename delete status sessions usage run resume review prune migrate init restore install sync sets tailor use up off enable disable add remove adopt legacy-show legacy-status legacy-list legacy-import legacy-migrate completion"

  # Complete command name if we're at position 1
  if [ \$cword -eq 1 ]; then
    COMPREPLY=($(compgen -W "\$commands" -- "\$cur"))
    return
  fi

  # suit run <suit> <harness>: the third word is a harness
  if [ "\${COMP_WORDS[1]}" = "run" ] && [ \$cword -eq 3 ]; then
    COMPREPLY=($(compgen -W "${ADAPTED_HARNESSES.join(" ")}" -- "\$cur"))
    return
  fi

  # Complete arguments based on command
  case "\$prev" in
    tailor|use|up|legacy-show)
      # Complete set names
      local sets=\$(suit completion --list-sets 2>/dev/null)
      COMPREPLY=($(compgen -W "\$sets" -- "\$cur"))
      ;;
    library)
      COMPREPLY=($(compgen -W "remove" -- "\$cur"))
      ;;
    enable|disable)
      # Complete skill names
      local skills=\$(suit completion --list-skills 2>/dev/null)
      COMPREPLY=($(compgen -W "\$skills" -- "\$cur"))
      ;;
    run|review|show|describe)
      # Complete suit names
      local suits=\$(suit completion --list-suits 2>/dev/null)
      COMPREPLY=($(compgen -W "\$suits" -- "\$cur"))
      ;;
    add|remove)
      # Check position: after add/remove comes set, then skill
      if [ \$cword -eq 3 ]; then
        # Third argument is skill name
        local skills=\$(suit completion --list-skills 2>/dev/null)
        COMPREPLY=($(compgen -W "\$skills" -- "\$cur"))
      else
        # Second argument is set name
        local sets=\$(suit completion --list-sets 2>/dev/null)
        COMPREPLY=($(compgen -W "\$sets" -- "\$cur"))
      fi
      ;;
    import|legacy-import)
      # File/directory completion (default behavior)
      ;;
    --suit)
      local suits=\$(suit completion --list-suits 2>/dev/null)
      COMPREPLY=($(compgen -W "\$suits" -- "\$cur"))
      ;;
    --kind)
      COMPREPLY=($(compgen -W "skills commands agents rules" -- "\$cur"))
      ;;
    as)
      # The --as flag takes a custom name (just let user type)
      ;;
  esac

  return
}

complete -o bashdefault -o default -o nospace -F _suit_completion suit
`;
}

function zshCompletion(): string {
  return `# zsh completion for suit
# Installation: Add this to ~/.zshrc:
#   eval "$(suit completion zsh)"

_suit_completion() {
  local -a commands
  commands=(
    'init:Migrate real skill dirs in the active folder into a managed library'
    'restore:Put the active skills dir back to its pre-init state'
    'install:Fetch a remote suit into quarantine, review it, register it'
    'sync:Re-fetch an installed suit; drifted components blocked until re-reviewed'
    'new:Create a suit'
    'show:Show a suit'"'"'s components, review state and pins'
    'list:List suits with origin and review state'
    'library:Library items, available skills and MCP servers with their suits'
    'info:Show one item'
    'note:Set your note on an item'
    'describe:Set a suit'"'"'s description'
    'edit:Add or remove items of a suit'
    'rename:Rename a suit'
    'delete:Remove a suit (not the library)'
    'status:Sessions suit run started in this directory'
    'usage:How often skills, commands, agents and MCP servers were used'
    'sessions:Every launched session and whether it is running'
    'sets:Show defined sets and which one (if any) is active'
    'tailor:Edit a legacy suit'
    'legacy-show:Show a legacy suit manifest'
    'legacy-status:Legacy worn suit and attention items'
    'legacy-list:Show every skill in the legacy library and whether it'"'"'s active'
    'legacy-import:Copy a skill folder into the legacy library'
    'use:Activate exactly the skills in a set, deactivating everything else'
    'enable:Activate a single skill without changing set membership'
    'disable:Deactivate a single skill without changing set membership'
    'add:Add a skill to a set'"'"'s definition'
    'remove:Remove a skill from a set'"'"'s definition'
    'import:Copy a skill folder or .md file into the library'
    'run:Launch one session wearing a suit'
    'resume:Resume a suit-launched session in its suit'
    'review:Review a suit'"'"'s changes'
    'prune:Remove cached builds and package copies nothing needs'
    'migrate:Copy legacy suits and library into the strongsuit home'
    'legacy-migrate:Relocate a legacy skillsets/agentsuit root to strongsuit'
    'completion:Show shell completion script'
  )

  local context line state

  _arguments -C \
    '(-h --help)'{-h,--help}'[show help]' \
    '(--project)--project[operate on ./.claude/skills instead of ~/.claude/skills]' \
    '1: :->command' \
    '*:: :->args'

  case \$state in
    command)
      _describe 'commands' commands
      ;;
    args)
      case \${words[2]} in
        use|up|tailor|legacy-show)
          # Complete with set names
          local sets=\$(suit completion --list-sets 2>/dev/null)
          _values 'sets' \$(echo "\$sets" | tr '\n' ' ')
          ;;
        library)
          _values 'library commands' remove
          ;;
        enable|disable)
          # Complete with skill names
          local skills=\$(suit completion --list-skills 2>/dev/null)
          _values 'skills' \$(echo "\$skills" | tr '\n' ' ')
          ;;
        run)
          if [ \${#words[@]} -eq 4 ]; then
            _values 'harnesses' ${ADAPTED_HARNESSES.join(" ")}
          else
            local suits=\$(suit completion --list-suits 2>/dev/null)
            _values 'suits' \$(echo "\$suits" | tr '\n' ' ')
          fi
          ;;
        review|show|describe)
          # Complete with suit names
          local suits=\$(suit completion --list-suits 2>/dev/null)
          _values 'suits' \$(echo "\$suits" | tr '\n' ' ')
          ;;
        add|remove)
          # Check position: second arg is set, third is skill
          if [ \${#words[@]} -eq 4 ]; then
            # Third argument is skill
            local skills=\$(suit completion --list-skills 2>/dev/null)
            _values 'skills' \$(echo "\$skills" | tr '\n' ' ')
          else
            # Second argument is set
            local sets=\$(suit completion --list-sets 2>/dev/null)
            _values 'sets' \$(echo "\$sets" | tr '\n' ' ')
          fi
          ;;
        sessions)
          local suits=\$(suit completion --list-suits 2>/dev/null)
          _arguments '--suit[only sessions wearing this suit]:suit:('"\$(echo "\$suits" | tr '\\n' ' ')"')' '--json[print one JSON document]'
          ;;
        import|legacy-import)
          # File/directory completion
          _files
          ;;
      esac
      ;;
  esac
}

_suit_completion
`;
}
