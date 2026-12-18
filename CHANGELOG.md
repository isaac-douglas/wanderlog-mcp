# Changelog

## [0.4.0](https://github.com/isaac-douglas/wanderlog-mcp/compare/v0.3.1...v0.4.0) (2026-12-18)


### Features

* add add_section, update_section and delete_section tools ([#31](https://github.com/isaac-douglas/wanderlog-mcp/issues/31)) ([37e5e28](https://github.com/isaac-douglas/wanderlog-mcp/commit/37e5e28c043dab69bd00ce9e115638487b58755e))
* add journal (travelogue) tools ([52577e6](https://github.com/isaac-douglas/wanderlog-mcp/commit/52577e6ae11c723395d8bdf055c290cc6dc4ac4b))
* add journal (travelogue) tools ([b9fd90a](https://github.com/isaac-douglas/wanderlog-mcp/commit/b9fd90ad0827c3a3ef2c9e5c72ebc09bcbb38c50))
* add list/remove/edit expense tools; allow unlinked expenses ([#13](https://github.com/isaac-douglas/wanderlog-mcp/issues/13)) ([7382741](https://github.com/isaac-douglas/wanderlog-mcp/commit/73827412b8b287d46248901ad64cb1cabac3e3d4))
* add wanderlog_add_transit (ferry/bus/train) and wanderlog_add_car_rental tools ([0e05507](https://github.com/isaac-douglas/wanderlog-mcp/commit/0e05507e69a86deb35939537ef72d8d97ea94dea))
* add wanderlog_search_hotels tool ([#6](https://github.com/isaac-douglas/wanderlog-mcp/issues/6)) ([8189532](https://github.com/isaac-douglas/wanderlog-mcp/commit/81895327edb7068525f3f19e46919ce4a218f39f))
* add wanderlog_set_checklist_item to tick and untick checklist items ([#100](https://github.com/isaac-douglas/wanderlog-mcp/issues/100)) ([3c1d0a6](https://github.com/isaac-douglas/wanderlog-mcp/commit/3c1d0a64f33526c14759e16ec77ffe6558d5869b))
* expose trip forwarding email and numeric id ([#8](https://github.com/isaac-douglas/wanderlog-mcp/issues/8)) ([052c86e](https://github.com/isaac-douglas/wanderlog-mcp/commit/052c86e23de32d7eca8146cfade7dc4d308b2aac))
* **formatter:** render ferry/bus/train/rentalCar blocks ([3763a36](https://github.com/isaac-douglas/wanderlog-mcp/commit/3763a36c551775dfe7c1b868301e32c36701e881))
* **journal:** default a reused stop's date to its itinerary day ([3b9eb68](https://github.com/isaac-douglas/wanderlog-mcp/commit/3b9eb6899c3c80f3cb2fb34915aeb7dfc7401506))
* **journal:** reuse existing trip places; prompt before journaling new ones ([ecd14dc](https://github.com/isaac-douglas/wanderlog-mcp/commit/ecd14dc4395da8e59fa0424786732a9dcbf6943b))
* let add_place accept a place_id for exact disambiguation ([#67](https://github.com/isaac-douglas/wanderlog-mcp/issues/67)) ([8e08bcd](https://github.com/isaac-douglas/wanderlog-mcp/commit/8e08bcd46820052e8ab8cd394a5debdaf4fb6932))
* move places and reorder places/lists ([#104](https://github.com/isaac-douglas/wanderlog-mcp/issues/104)) ([66a386d](https://github.com/isaac-douglas/wanderlog-mcp/commit/66a386d65efd34de30987414a15d652937d2a636))
* read and write note formatting as Markdown ([#103](https://github.com/isaac-douglas/wanderlog-mcp/issues/103)) ([a5ed770](https://github.com/isaac-douglas/wanderlog-mcp/commit/a5ed7705729ebf097cee99e04adfdf67856b3359))
* **resolver:** natural refs for ferry/bus/rental car; document in add_expense ([0195891](https://github.com/isaac-douglas/wanderlog-mcp/commit/0195891c284d9ec714c621d561603bc67da56225))
* **server:** register add_transit and add_car_rental tools ([482c4cf](https://github.com/isaac-douglas/wanderlog-mcp/commit/482c4cfb7705be5a6bf389b41dbc4b95fc668c70))
* **shared:** transit/rental-car block builders, section-insert op, chronology validation ([3fd7bf6](https://github.com/isaac-douglas/wanderlog-mcp/commit/3fd7bf6a363f9d3b3435ba86bfb282a590f28761))
* show transit block notes in get_trip output ([#88](https://github.com/isaac-douglas/wanderlog-mcp/issues/88)) ([6b9de4b](https://github.com/isaac-douglas/wanderlog-mcp/commit/6b9de4bbc169e2c0a2c4c80bdd7de05348520888))
* **tools:** add wanderlog_add_car_rental ([a2a7c4b](https://github.com/isaac-douglas/wanderlog-mcp/commit/a2a7c4b56ab08656175b5985fe4012b689f51d8e))
* **tools:** add wanderlog_add_transit (ferry/bus/train) ([4453f87](https://github.com/isaac-douglas/wanderlog-mcp/commit/4453f87d9f9b3a832fb0b6203cc8b834f1c68561))
* **types:** add TransitBlock and RentalCarBlock, replace TrainBlock ([fd548d4](https://github.com/isaac-douglas/wanderlog-mcp/commit/fd548d46fca0549af5c0c4f9a13ba122a8f747c1))


### Bug Fixes

* **auth:** retry failed startup probe ([396e766](https://github.com/isaac-douglas/wanderlog-mcp/commit/396e766264717a196573f84a3f06c780e203a3be))
* **auth:** retry failed startup probe ([6aa595e](https://github.com/isaac-douglas/wanderlog-mcp/commit/6aa595e1dbe40fa32fcf05aa7168b2465d8de6e8))
* create notes with a single insert ([#85](https://github.com/isaac-douglas/wanderlog-mcp/issues/85)) ([55f951a](https://github.com/isaac-douglas/wanderlog-mcp/commit/55f951a3ce9a69329cec6d665dce8f5c511facc0))
* derive MCP server version from package.json ([614f0fb](https://github.com/isaac-douglas/wanderlog-mcp/commit/614f0fb0c0a03490785671e195df650596abfd62))
* derive MCP server version from package.json instead of hardcoding ([4632d5d](https://github.com/isaac-douglas/wanderlog-mcp/commit/4632d5dcca0b376dc12ab1ef2c408c0710682139))
* **http:** answer 502, not 403, when Wanderlog fails the login check ([#90](https://github.com/isaac-douglas/wanderlog-mcp/issues/90)) ([4d4adbf](https://github.com/isaac-douglas/wanderlog-mcp/commit/4d4adbf3197fe73c59bcf4260640501f97535201))
* make annotate_place replace an existing note instead of appending ([#76](https://github.com/isaac-douglas/wanderlog-mcp/issues/76)) ([dc0c49c](https://github.com/isaac-douglas/wanderlog-mcp/commit/dc0c49c5694bdd739bf5356d6b410061c8ca7ddc))
* make custom section mutations unambiguous ([#69](https://github.com/isaac-douglas/wanderlog-mcp/issues/69)) ([6e47231](https://github.com/isaac-douglas/wanderlog-mcp/commit/6e47231ef374179bd6fac694e783f807a00cf7a6))
* populate block.imageKeys so places show photos on iOS/iPadOS ([#10](https://github.com/isaac-douglas/wanderlog-mcp/issues/10)) ([#29](https://github.com/isaac-douglas/wanderlog-mcp/issues/29)) ([839e672](https://github.com/isaac-douglas/wanderlog-mcp/commit/839e6724a4e89a609a64e196702a62c11515549b))
* resolve mutation paths under trip lock ([#57](https://github.com/isaac-douglas/wanderlog-mcp/issues/57)) ([74b2585](https://github.com/isaac-douglas/wanderlog-mcp/commit/74b25857e70d2f7c132c73a8a97bafea447a7b56))
* **sharedb:** reject connect() on pre-handshake close or rejection ([#84](https://github.com/isaac-douglas/wanderlog-mcp/issues/84)) ([02c8165](https://github.com/isaac-douglas/wanderlog-mcp/commit/02c8165daf16591cfe55f5b7ad7029adaaae5846))
* **sharedb:** send handshake after init; stop stale sockets crashing the server ([#82](https://github.com/isaac-douglas/wanderlog-mcp/issues/82)) ([27e1d78](https://github.com/isaac-douglas/wanderlog-mcp/commit/27e1d78c19e7ebfc8a10f75c511084aeae11ca5a))
* skip autocomplete suggestions that have no place_id ([#77](https://github.com/isaac-douglas/wanderlog-mcp/issues/77)) ([a0cc6ba](https://github.com/isaac-douglas/wanderlog-mcp/commit/a0cc6ba3dac0ca3e5ab637d6e16c4cdba5578baa))
