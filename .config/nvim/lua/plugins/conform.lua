-- Install: yay -S prettier stylua shfmt taplo-cli
-- Install: nimble install nph
-- Install: pipx install ruff djlint
-- Install: rustup component add rustfmt

return {
  {
    "stevearc/conform.nvim",
    event = "VeryLazy",
    opts = {
      notify_on_error = true,
      format_on_save = false,
      formatters_by_ft = {
        c = { lsp_format = "prefer" },
        fish = { "fish_indent" },
        jinja = { "djlint" },
        htmldjango = { "djlint" },
        json = { "prettier", stop_on_first = true, timeout_ms = 500 },
        jsonc = { "prettier", stop_on_first = true, timeout_ms = 500 },
        -- jsonl: prettier does not support jsonl
        lua = { "stylua" },
        -- injected first: conform bug when it runs after a formatter that changes line count
        markdown = { "injected", "prettier" },
        nim = { "nph" },
        python = { "ruff_format", "ruff_organize_imports", timeout_ms = 500 },
        rust = { "rustfmt", timeout_ms = 500, lsp_format = "prefer" },
        sh = { "shfmt" },
        toml = { "taplo" },
        yaml = { "prettier" },
        zig = { "zigfmt" },
        zsh = { "shfmt" },

        -- For filetypes without a formatter:
        ["_"] = { "trim_whitespace", "trim_newlines" },
      },
      formatters = {
        stylua = {
          prepend_args = {
            "--indent-type",
            "Spaces",
            "--indent-width",
            "2",
          },
        },
        prettier = {
          prepend_args = function(_, ctx)
            -- ignore .gitignore/.prettierignore files on manual formatting
            local args = { "--ignore-path", "/dev/null" }
            if ctx.filename:match("[^/]+$") == "SKILL.md" then
              vim.list_extend(args, { "--prose-wrap", "never" })
            else
              vim.list_extend(args, { "--prose-wrap", "always" })
            end
            return args
          end,
        },
      },
    },
    init = function()
      vim.o.formatexpr = "v:lua.require'conform'.formatexpr()"
    end,
    keys = {
      {
        "<leader>f",
        function()
          require("conform").format()
        end,
        desc = "Conform: Format file",
      },
    },
  },
}
