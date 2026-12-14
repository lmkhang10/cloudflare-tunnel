# Cloudflare Tool Kit — shortcuts dễ nhớ
.DEFAULT_GOAL := help

NPM ?= npm
CLI := node dist/cli/main.js
URL ?= http://127.0.0.1:8000
NAME ?= my-project
HOSTNAME ?=
PROJECT ?=
BUMP ?= patch

.PHONY: publish-legacy help setup global build test init doctor ui tray daemon daemon-stop autostart quick create start stop status npm-login publish-check publish release

help: ## Xem các lệnh
	@printf "Cloudflare Tool Kit\n\n"
	@printf "  make setup              Cài dependency và build\n"
	@printf "  make global             Cài CLI global (cftk; cftunnel và cf-tunnel vẫn dùng được)\n"
	@printf "  make init               Wizard text-only\n"
	@printf "  make ui                 Mở live UI (chạy ngầm qua background service)\n"
	@printf "  make tray               Cài/chạy app menu bar (Electron)\n"
	@printf "  make daemon             Bật background service (daemon-stop để tắt)\n"
	@printf "  make autostart          Bật chạy cùng hệ thống (macOS launchd)\n"
	@printf "  make quick URL=...      Preview quick tunnel\n"
	@printf "  make create NAME=...    Preview named tunnel\n"
	@printf "  make doctor             Kiểm tra môi trường\n"
	@printf "  make test               Chạy test\n"
	@printf "  make start PROJECT=id    Start project đã lưu (stop/status tương tự)\n"
	@printf "\nPublish npm:\n"
	@printf "  make npm-login           Đăng nhập npm (npm login)\n"
	@printf "  make publish-check       Test + xem trước nội dung package (dry-run)\n"
	@printf "  make publish             Publish version hiện tại lên npm\n"
	@printf "  make release [BUMP=patch|minor|major]  Bump version, publish, push tag\n"

setup: ## Cài dependency và build
	$(NPM) install
	$(NPM) run build

global: build ## Đóng gói và cài CLI global từ source hiện tại
	$(NPM) pack
	@# The package was called cloudflare-tunnel-kit before 0.4.0 and owns the same cftunnel command.
	-$(NPM) uninstall --global cloudflare-tunnel-kit >/dev/null 2>&1
	$(NPM) install --global ./cloudflare-tool-kit-$(shell node -p "require('./package.json').version").tgz
	rm -f ./cloudflare-tool-kit-*.tgz

build: ## Build package
	$(NPM) run build

test: ## Chạy test
	$(NPM) test

init: build ## Mở wizard text-only
	$(CLI) init

doctor: build ## Kiểm tra môi trường
	$(CLI) doctor

ui: build ## Chạy live UI trên localhost
	$(CLI) ui

tray: build ## Cài/chạy app menu bar
	$(CLI) tray

daemon: build ## Bật background service
	$(CLI) daemon start

daemon-stop: build ## Tắt background service và mọi tunnel
	$(CLI) daemon stop

autostart: build ## Bật chạy cùng hệ thống (macOS)
	$(CLI) autostart enable

quick: build ## Preview quick tunnel
	$(CLI) quick --url "$(URL)" --dry-run

create: build ## Preview named tunnel
	$(CLI) create --url "$(URL)" --name "$(NAME)" $(if $(HOSTNAME),--hostname "$(HOSTNAME)") --dry-run

start: build ## Start project đã lưu
	$(CLI) start --project "$(PROJECT)"

stop: build ## Stop project đã lưu
	$(CLI) stop --project "$(PROJECT)"

status: build ## Xem trạng thái project đã lưu
	$(CLI) status --project "$(PROJECT)"

npm-login: ## Đăng nhập npm
	$(NPM) login

publish-check: test ## Test + xem trước package sẽ publish
	@$(NPM) whoami >/dev/null || (echo "Chưa đăng nhập npm. Chạy: make npm-login" && exit 1)
	$(NPM) pack --dry-run

publish: publish-check ## Publish version hiện tại lên npm (cả tên cũ cloudflare-tunnel-kit)
	@test -z "$$(git status --porcelain)" || (echo "Working tree chưa sạch, commit trước khi publish." && exit 1)
	@# Chạy lại sau khi tên mới đã gửi (ví dụ tên cũ lỗi OTP) thì bỏ qua tên mới thay vì lỗi 403.
	@if $(NPM) view "$$(node -p "require('./package.json').name")@$$(node -p "require('./package.json').version")" version >/dev/null 2>&1; then echo "Tên mới đã có version này trên npm, bỏ qua."; else $(NPM) publish --access public; fi
	$(MAKE) publish-legacy

# Bản cài từ trước khi đổi tên cập nhật theo tên cũ, nên mỗi bản phát hành cũng publish dưới tên đó.
# Đặt LEGACY=0 khi đã ngừng hỗ trợ tên cũ.
LEGACY ?= 1
publish-legacy: ## Publish lại version hiện tại dưới tên cũ cloudflare-tunnel-kit
	@if [ "$(LEGACY)" = "1" ]; then node scripts/publish-legacy.mjs $(if $(OTP),--otp=$(OTP)); else echo "Bỏ qua tên cũ (LEGACY=0)."; fi

release: ## Bump version (BUMP=patch|minor|major), publish, push commit + tag
	@test -z "$$(git status --porcelain)" || (echo "Working tree chưa sạch, commit trước khi release." && exit 1)
	$(MAKE) publish-check
	$(NPM) version $(BUMP) -m "chore: bump version to %s"
	$(NPM) publish --access public
	$(MAKE) publish-legacy
	git push --follow-tags
