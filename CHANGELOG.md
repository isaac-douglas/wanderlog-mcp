# Changelog

## [0.5.2](https://github.com/isaac-douglas/wanderlog-mcp/compare/v0.5.1...v0.5.2) (2026-12-31)


### Bug Fixes

* guard the hotel price band, far namesakes and queued writes on a silent trip ([6a148af](https://github.com/isaac-douglas/wanderlog-mcp/commit/6a148af5abe309c4681864eff9482fbf3ad4a790))
* keep the first result, share only slow connection failures, recheck before sending ([4b82ebd](https://github.com/isaac-douglas/wanderlog-mcp/commit/4b82ebd49c5b4f3c8fa00f79af57505d8b242c5e))
* **search_hotels:** search again without the band only when most offers are outside it ([2d62a8b](https://github.com/isaac-douglas/wanderlog-mcp/commit/2d62a8be8c06f9a55a01977acd5d792f24176208))
* send a capped hotel search its filters, label prices, and ask where a name is unclear ([d810f7c](https://github.com/isaac-douglas/wanderlog-mcp/commit/d810f7c6e9e7811b689a092c57f33fee9056051b))
* try an unanswered handshake or subscribe once more on a new connection ([36a0640](https://github.com/isaac-douglas/wanderlog-mcp/commit/36a064028fd8e966e73dda94ef0348f162ab8eb2))

## [0.5.1](https://github.com/isaac-douglas/wanderlog-mcp/compare/v0.5.0...v0.5.1) (2026-12-31)


### Bug Fixes

* order and filter hotel offers here, and show scales, price basis and one link ([a7e9be0](https://github.com/isaac-douglas/wanderlog-mcp/commit/a7e9be0aef4c06c358d2bfd5ea00ec5719b2ad91))
* find places by kind, not only by name ([b4c7d89](https://github.com/isaac-douglas/wanderlog-mcp/commit/b4c7d8951d61b0c0818583668fe333c110611b05))
* take an exact destination name over a more popular other place ([5411159](https://github.com/isaac-douglas/wanderlog-mcp/commit/541115998ef25eb87479fb7dc1fa324c073557a6))
* print links within Wanderlog as whole https://wanderlog.com links ([6f35690](https://github.com/isaac-douglas/wanderlog-mcp/commit/6f356903a0367703bb023f9869cac85825f6ca83))
* leave out a guide's or trip's missing dates, days and counts ([7c4448b](https://github.com/isaac-douglas/wanderlog-mcp/commit/7c4448b7d0affb64c4f1c6637791c07eee859e47))
* do not take a state for the city named before it ([b3d9fd2](https://github.com/isaac-douglas/wanderlog-mcp/commit/b3d9fd28e664c103e84985b9ba115c563a9f43f6))
* rank thin ratings last, and keep what a failed search part had found ([2c7024d](https://github.com/isaac-douglas/wanderlog-mcp/commit/2c7024d2bd7b8610ef4ec8b4c95205d968bd63e6))

## [0.5.0](https://github.com/isaac-douglas/wanderlog-mcp/compare/v0.4.0...v0.5.0) (2026-12-31)


### Features

* **http:** add a single-user mode behind an access key ([652ab5f](https://github.com/isaac-douglas/wanderlog-mcp/commit/652ab5f998f193a8466bbde0dce60d92b49c5ba3))


### Bug Fixes

* **deps:** update ws to 8.23.4 for four security advisories ([0971440](https://github.com/isaac-douglas/wanderlog-mcp/commit/0971440472b9985cb867aeb658ddc1d94b073547))
* **http:** answer other methods 405, take 1 MB bodies, restart on Fly ([6f965c1](https://github.com/isaac-douglas/wanderlog-mcp/commit/6f965c10c178d46977bc627b69b0a0e1b45e2b49))
* stop serving old trips over a connection that died silently ([9ff8033](https://github.com/isaac-douglas/wanderlog-mcp/commit/9ff8033aac5ab12b5f47057b9388d80af41ecd47))

## [0.4.0](https://github.com/isaac-douglas/wanderlog-mcp/compare/v0.3.1...v0.4.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* calls that worked in 0.3 may now fail or do something else (see "Upgrading from 0.3" in the README)
    - `wanderlog_get_trip_url` without `mode` gives the view-only link: pass `mode: "edit"` for the edit link
    - `wanderlog_search_guides` replies in text, not JSON, and `wanderlog_get_guide` prints no `Key:` line
    - `wanderlog_remove_place`, `wanderlog_annotate_place` and `wanderlog_add_expense` change nothing when a reference can mean several things: use the full name, a day or an ordinal
    - ordinals such as "1st hotel" count bookings by date, not by their place in the list
    - "May 4" is refused where a trip has two: give YYYY-MM-DD
    - `wanderlog_edit_note` refuses text that occurs twice in one note: quote more of it
    - note and checklist-item text is read as Markdown: put a backslash before a marker to keep it
    - `wanderlog_annotate_place` replaces a place's note: include the old text to keep it
    - `wanderlog_add_note` refuses `day: ""`: omit `day`
    - part of a place's name counts only from the start of a word: use the start of a word, or the full name
    - "one", "item", "place", "thing", "stop" and "entry" name nothing unless a place is called that: give the place's name
    - `24:00` is refused: for midnight use `00:00`, not `24:00`
    - equal `start_time` and `end_time` are refused: give only `start_time`
    - the HTTP server refuses web pages on other hosts unless listed in `WANDERLOG_ALLOWED_ORIGINS`
    - the HTTP server now listens on the address in `HOST`: unset it to listen on every interface

### Features

* a write's reply shows the full text it left behind ([0d62b38](https://github.com/isaac-douglas/wanderlog-mcp/commit/0d62b38230bbdb760831bb94418db1e39583eb72))
* add add_section, update_section and delete_section tools ([#31](https://github.com/isaac-douglas/wanderlog-mcp/issues/31)) ([37e5e28](https://github.com/isaac-douglas/wanderlog-mcp/commit/37e5e28c043dab69bd00ce9e115638487b58755e))
* add at a chosen position, add or remove checklist items, and quote notes back in full ([1338925](https://github.com/isaac-douglas/wanderlog-mcp/commit/1338925ca0b272f70d0891ee9d9e2975e1b26659))
* add journal (travelogue) tools ([52577e6](https://github.com/isaac-douglas/wanderlog-mcp/commit/52577e6ae11c723395d8bdf055c290cc6dc4ac4b))
* add journal (travelogue) tools ([b9fd90a](https://github.com/isaac-douglas/wanderlog-mcp/commit/b9fd90ad0827c3a3ef2c9e5c72ebc09bcbb38c50))
* add list/remove/edit expense tools; allow unlinked expenses ([#13](https://github.com/isaac-douglas/wanderlog-mcp/issues/13)) ([7382741](https://github.com/isaac-douglas/wanderlog-mcp/commit/73827412b8b287d46248901ad64cb1cabac3e3d4))
* add wanderlog_add_flight and wanderlog_edit_flight tools ([#111](https://github.com/isaac-douglas/wanderlog-mcp/issues/111)) ([3971107](https://github.com/isaac-douglas/wanderlog-mcp/commit/39711077d8ae526009761174bd26a740a8fd6954))
* add wanderlog_add_transit (ferry/bus/train) and wanderlog_add_car_rental tools ([0e05507](https://github.com/isaac-douglas/wanderlog-mcp/commit/0e05507e69a86deb35939537ef72d8d97ea94dea))
* add wanderlog_move_block to move an item among the others in its day or list (b946034) ([67a87e2](https://github.com/isaac-douglas/wanderlog-mcp/commit/67a87e260bab30ecdcd75073bb1180c5da0a9513))
* add wanderlog_search_hotels tool ([#6](https://github.com/isaac-douglas/wanderlog-mcp/issues/6)) ([8189532](https://github.com/isaac-douglas/wanderlog-mcp/commit/81895327edb7068525f3f19e46919ce4a218f39f))
* add wanderlog_set_checklist_item to tick and untick checklist items ([#100](https://github.com/isaac-douglas/wanderlog-mcp/issues/100)) ([3c1d0a6](https://github.com/isaac-douglas/wanderlog-mcp/commit/3c1d0a64f33526c14759e16ec77ffe6558d5869b))
* add wanderlog_sort_day and wanderlog_delete_trip tools ([#112](https://github.com/isaac-douglas/wanderlog-mcp/issues/112)) ([041ae7c](https://github.com/isaac-douglas/wanderlog-mcp/commit/041ae7cc0eb69dce29b63268cb22972135e6eb81))
* add_checklist can put a checklist in an undated list, chosen by its heading (1364093) ([67a87e2](https://github.com/isaac-douglas/wanderlog-mcp/commit/67a87e260bab30ecdcd75073bb1180c5da0a9513))
* add_note can put a note in an undated list, chosen by its heading (09b19e9) ([67a87e2](https://github.com/isaac-douglas/wanderlog-mcp/commit/67a87e260bab30ecdcd75073bb1180c5da0a9513))
* add_place can show a real address or landmark under your own name ([ece47da](https://github.com/isaac-douglas/wanderlog-mcp/commit/ece47da161deffc96f61efcd416895af1dfb46dd))
* annotate every tool ([14459ca](https://github.com/isaac-douglas/wanderlog-mcp/commit/14459ca456a808f60c3e76dd41ee20268d3db820))
* expose trip forwarding email and numeric id ([#8](https://github.com/isaac-douglas/wanderlog-mcp/issues/8)) ([052c86e](https://github.com/isaac-douglas/wanderlog-mcp/commit/052c86e23de32d7eca8146cfade7dc4d308b2aac))
* **formatter:** render ferry/bus/train/rentalCar blocks ([3763a36](https://github.com/isaac-douglas/wanderlog-mcp/commit/3763a36c551775dfe7c1b868301e32c36701e881))
* **journal:** default a reused stop's date to its itinerary day ([3b9eb68](https://github.com/isaac-douglas/wanderlog-mcp/commit/3b9eb6899c3c80f3cb2fb34915aeb7dfc7401506))
* **journal:** reuse existing trip places; prompt before journaling new ones ([ecd14dc](https://github.com/isaac-douglas/wanderlog-mcp/commit/ecd14dc4395da8e59fa0424786732a9dcbf6943b))
* let add_place accept a place_id for exact disambiguation ([#67](https://github.com/isaac-douglas/wanderlog-mcp/issues/67)) ([8e08bcd](https://github.com/isaac-douglas/wanderlog-mcp/commit/8e08bcd46820052e8ab8cd394a5debdaf4fb6932))
* move places and reorder places/lists ([#104](https://github.com/isaac-douglas/wanderlog-mcp/issues/104)) ([66a386d](https://github.com/isaac-douglas/wanderlog-mcp/commit/66a386d65efd34de30987414a15d652937d2a636))
* move_block moves notes, checklists and reservations to another day or list ([02cac6d](https://github.com/isaac-douglas/wanderlog-mcp/commit/02cac6d26ac5a09074756575439cbda8ba366287))
* read and write note formatting as Markdown ([#103](https://github.com/isaac-douglas/wanderlog-mcp/issues/103)) ([a5ed770](https://github.com/isaac-douglas/wanderlog-mcp/commit/a5ed7705729ebf097cee99e04adfdf67856b3359))
* **resolver:** natural refs for ferry/bus/rental car; document in add_expense ([0195891](https://github.com/isaac-douglas/wanderlog-mcp/commit/0195891c284d9ec714c621d561603bc67da56225))
* **server:** register add_transit and add_car_rental tools ([482c4cf](https://github.com/isaac-douglas/wanderlog-mcp/commit/482c4cfb7705be5a6bf389b41dbc4b95fc668c70))
* **shared:** transit/rental-car block builders, section-insert op, chronology validation ([3fd7bf6](https://github.com/isaac-douglas/wanderlog-mcp/commit/3fd7bf6a363f9d3b3435ba86bfb282a590f28761))
* show transit block notes in get_trip output ([#88](https://github.com/isaac-douglas/wanderlog-mcp/issues/88)) ([6b9de4b](https://github.com/isaac-douglas/wanderlog-mcp/commit/6b9de4bbc169e2c0a2c4c80bdd7de05348520888))
* **tools:** add wanderlog_add_car_rental ([a2a7c4b](https://github.com/isaac-douglas/wanderlog-mcp/commit/a2a7c4b56ab08656175b5985fe4012b689f51d8e))
* **tools:** add wanderlog_add_transit (ferry/bus/train) ([4453f87](https://github.com/isaac-douglas/wanderlog-mcp/commit/4453f87d9f9b3a832fb0b6203cc8b834f1c68561))
* **types:** add TransitBlock and RentalCarBlock, replace TrainBlock ([fd548d4](https://github.com/isaac-douglas/wanderlog-mcp/commit/fd548d46fca0549af5c0c4f9a13ba122a8f747c1))
* write, replace or clear a list's or day's own note ([b9a53ec](https://github.com/isaac-douglas/wanderlog-mcp/commit/b9a53ec486d95cbd5ea39dc8b4ec213d8427ce43))


### Bug Fixes

* a blank or look-alike reference no longer removes or changes an item the user did not name ([24a2db9](https://github.com/isaac-douglas/wanderlog-mcp/commit/24a2db9cd412de87d0ed48c5f895a13deafa04eb))
* a blank section name no longer deletes or fills the untitled list ([a3bb97a](https://github.com/isaac-douglas/wanderlog-mcp/commit/a3bb97ab0d89e639161db1589a25ed85c3902808))
* a currency switch no longer goes unreported or rests on one price, and a hotel search answers within 60 s ([043d936](https://github.com/isaac-douglas/wanderlog-mcp/commit/043d936c96e7bfba5a65d3ac91f139774462c32a))
* a day or an order with no name, or a name not on that day, moves nothing ([5823116](https://github.com/isaac-douglas/wanderlog-mcp/commit/5823116be140f50ab1597c284d205611f6272a6e))
* a doubled ordinal picks nothing else, and offered references reach their entry ([9a26c09](https://github.com/isaac-douglas/wanderlog-mcp/commit/9a26c091cc5dd580f1d8acf70e922e32fe961d48))
* a finished delete is not reported as failed, and a renamed default list is not guessed ([8bfd337](https://github.com/isaac-douglas/wanderlog-mcp/commit/8bfd337cece7b1bad3901e54d4a9371a046f4aaa))
* a hotel search in another currency no longer leaves the account set to it ([9f939e9](https://github.com/isaac-douglas/wanderlog-mcp/commit/9f939e944b18fe4ebbc22c4340338e6c621bcee1))
* a hotel search no longer fails on one passing 502, 503 or 504 ([2e24fd0](https://github.com/isaac-douglas/wanderlog-mcp/commit/2e24fd01a066900b8c1b0e2d3a78f0ad26cdf676))
* a hotel search out of time keeps the offers it has, and says more about a currency it could not set back ([5a22953](https://github.com/isaac-douglas/wanderlog-mcp/commit/5a2295315f250cdfbb917d2bcfe09a8835ddd2fa))
* a note or time that someone rewrote is not called unsaved ([aa5dd13](https://github.com/isaac-douglas/wanderlog-mcp/commit/aa5dd13f3cd21e06b127b206128c01be12c24cac))
* a refused delete no longer cuts off saves under way on the trip ([7f6d756](https://github.com/isaac-douglas/wanderlog-mcp/commit/7f6d756ffea5b2ad806d483086b8fa9c6b461b6e))
* a start or end time given alone cannot make a backwards window ([d639cbd](https://github.com/isaac-douglas/wanderlog-mcp/commit/d639cbd85ca525d115a22692db0be94fd75f5f0b))
* a word for an item or a part of one is no name, and reorder_places reads days right ([882df4d](https://github.com/isaac-douglas/wanderlog-mcp/commit/882df4db0369a5091fed579439d169b0159e4579))
* a word inside a name picks nothing, and names are found as typed ([5a443a7](https://github.com/isaac-douglas/wanderlog-mcp/commit/5a443a75c6ee5b3fef1dca64370a0984e6d4bd77))
* accept a cookie pasted with its "Cookie:" header name ([f7cf69f](https://github.com/isaac-douglas/wanderlog-mcp/commit/f7cf69fed1b1965972b662143df6c2a8e884991a))
* add_journal takes the place whose whole name was given ([b6daa14](https://github.com/isaac-douglas/wanderlog-mcp/commit/b6daa14620e6e60061b2b9e67ba6da4dd3d8a115))
* an add no longer claims what a move or removal at the same moment took away ([2c056c5](https://github.com/isaac-douglas/wanderlog-mcp/commit/2c056c504bd5307a84aaaf5e3b4810cf3ed72ade))
* an add says so when the day or list was removed at the same moment ([6552e7e](https://github.com/isaac-douglas/wanderlog-mcp/commit/6552e7ec3f9c77bf25ff435bddc1fb39b710a70a))
* an expense added without a currency is recorded in WANDERLOG_DEFAULT_CURRENCY, not always in US dollars ([fd16b87](https://github.com/isaac-douglas/wanderlog-mcp/commit/fd16b87bba84da2de2955c1f518e7bca02976bf7))
* an HTTP request that fails early no longer keeps its session for good ([e6b6ba6](https://github.com/isaac-douglas/wanderlog-mcp/commit/e6b6ba6d3b6bb371dcab8de9c05bd8e6dd66a00a))
* an ordinal in a name or a note no longer picks another place ([a9dcf9e](https://github.com/isaac-douglas/wanderlog-mcp/commit/a9dcf9e8745be772aa930b2554c8475b2658933f))
* an unnamed list is shown as (untitled), and found by it on a new trip ([6074c7a](https://github.com/isaac-douglas/wanderlog-mcp/commit/6074c7a9dd450b8205d47668d6cb0614d7807ca2))
* annotate_place no longer reports failure for a note ending in a list ([f48572b](https://github.com/isaac-douglas/wanderlog-mcp/commit/f48572bf72d273c9e372105f336f0a5098a822ea))
* ask Wanderlog's op log who wrote each version ([0e47fde](https://github.com/isaac-douglas/wanderlog-mcp/commit/0e47fde9117dbf57f8ec07614d366ed703d730a1))
* assistants search once to add a place, know every trip tool takes the key, and ask before journaling a place that isn't in the trip ([8c8a192](https://github.com/isaac-douglas/wanderlog-mcp/commit/8c8a192a5a0b82ada0dd090a2abc56db51345ae3))
* **auth:** retry failed startup probe ([396e766](https://github.com/isaac-douglas/wanderlog-mcp/commit/396e766264717a196573f84a3f06c780e203a3be))
* **auth:** retry failed startup probe ([6aa595e](https://github.com/isaac-douglas/wanderlog-mcp/commit/6aa595e1dbe40fa32fcf05aa7168b2465d8de6e8))
* check every write against Wanderlog before saying it was made ([cd92152](https://github.com/isaac-douglas/wanderlog-mcp/commit/cd9215265d43d88d63e2514caab48b4554f46811))
* check the trip when an acked write has no readable log, and wait out a throttled fetch ([6a422bb](https://github.com/isaac-douglas/wanderlog-mcp/commit/6a422bb123c8164993852bc9a93bd0caa9943a48))
* close bold italic after an escaped star without reading back over the text ([1ab8f2e](https://github.com/isaac-douglas/wanderlog-mcp/commit/1ab8f2efae76cc58847151775f4e6dfe83484940))
* close false passes in the quality gate and release flow ([b891af0](https://github.com/isaac-douglas/wanderlog-mcp/commit/b891af0a476fd68236df56ba87c5e69ec969b0a9))
* close the gaps the review found in refusal handling ([bda371c](https://github.com/isaac-douglas/wanderlog-mcp/commit/bda371cca69d3385d9ed4e19551385e553bc0d9b))
* close the gaps the review found in the server changes ([7031f94](https://github.com/isaac-douglas/wanderlog-mcp/commit/7031f949eadd68edacfe343066cde534a24f7f01))
* collapse spacing in each name of a candidate, not the whole line ([1e07c83](https://github.com/isaac-douglas/wanderlog-mcp/commit/1e07c83a6776ac4189be43e6898c73b20c49c7e0))
* correct wrong tool hints ([257e461](https://github.com/isaac-douglas/wanderlog-mcp/commit/257e461d883675ab8463b4b9ff79bdc1858f8fbe))
* create notes with a single insert ([#85](https://github.com/isaac-douglas/wanderlog-mcp/issues/85)) ([55f951a](https://github.com/isaac-douglas/wanderlog-mcp/commit/55f951a3ce9a69329cec6d665dce8f5c511facc0))
* create_trip reports a missing key as a failure, and prints no "null" ([d053e94](https://github.com/isaac-douglas/wanderlog-mcp/commit/d053e9446edefd52009c9d4699ca54a230131a3f))
* creating a trip no longer tells the assistant to fill it with places, notes and checklists nobody asked for ([b36c365](https://github.com/isaac-douglas/wanderlog-mcp/commit/b36c365a66b6d3bebc073554484ae6d4c51147c8))
* delete_section no longer removes a list's contents without being told to ([8e3b954](https://github.com/isaac-douglas/wanderlog-mcp/commit/8e3b954a9ad2408dcc7f8277eef92be554a7bc41))
* deleting or renaming "Places" does not take a list of the user's own for it ([eb31399](https://github.com/isaac-douglas/wanderlog-mcp/commit/eb31399df1e4987d64fa4c7f3032b97fd6384b9d))
* derive MCP server version from package.json ([614f0fb](https://github.com/isaac-douglas/wanderlog-mcp/commit/614f0fb0c0a03490785671e195df650596abfd62))
* derive MCP server version from package.json instead of hardcoding ([4632d5d](https://github.com/isaac-douglas/wanderlog-mcp/commit/4632d5dcca0b376dc12ab1ef2c408c0710682139))
* do not fail a write over a throttled re-read or a socket that is just closing ([64909e0](https://github.com/isaac-douglas/wanderlog-mcp/commit/64909e01ac01c5c83cbc45e5691c3b9e0a10b97d))
* don't add another editor's change twice to the cached trip ([d280e4b](https://github.com/isaac-douglas/wanderlog-mcp/commit/d280e4b7384bbfd9f7bcd54d5c217d3bc0f16f9b))
* don't drop a write when a read arrives during a rate-limit wait ([34e4624](https://github.com/isaac-douglas/wanderlog-mcp/commit/34e46246de9d376fa66c3a3cadc7275f574bab31))
* don't keep a trip copy that a write's own check found wrong ([252469a](https://github.com/isaac-douglas/wanderlog-mcp/commit/252469aa5193178fbffa0c2cd315eb894f90f5b2))
* don't say a write was not saved on the word of reads that may be behind ([a29793e](https://github.com/isaac-douglas/wanderlog-mcp/commit/a29793ef35a53153f77989fa0601b05f76d02a5d))
* don't take an old copy of the trip as proof that something was removed ([3b3b109](https://github.com/isaac-douglas/wanderlog-mcp/commit/3b3b109f7a05192943957ff70b64b38b7981f917))
* drop a cached trip when its connection closes, so the next use loads it afresh (6225b59) ([67a87e2](https://github.com/isaac-douglas/wanderlog-mcp/commit/67a87e260bab30ecdcd75073bb1180c5da0a9513))
* edit text flight endpoints and trips without a budget, journal or amount ([2530bbf](https://github.com/isaac-douglas/wanderlog-mcp/commit/2530bbf373c45c2ec8038979834f7dbf3b2490a5))
* edit_note keeps a link on exactly the URL when punctuation or part of it changes ([742c7f4](https://github.com/isaac-douglas/wanderlog-mcp/commit/742c7f40809bd1dac44bf8e384c192e42667b6a5))
* edit_note keeps bold, italic and links, and edits across them ([978a27a](https://github.com/isaac-douglas/wanderlog-mcp/commit/978a27a6ae034239308baa15759b35ed698b595c))
* edit_note keeps the link on a URL that an edit runs into from another ([953ac27](https://github.com/isaac-douglas/wanderlog-mcp/commit/953ac27e0ba05df2022f05f0290e83cef6a93438))
* edit_note leaves the links of URLs it was not asked to change ([9f69fc7](https://github.com/isaac-douglas/wanderlog-mcp/commit/9f69fc799d05c6554df5111560f8a6dd1fcdce15))
* edit_note no longer corrupts a note that has an image before the match ([672f226](https://github.com/isaac-douglas/wanderlog-mcp/commit/672f2260ee552b18a6691137db3c3db9f00fa2ba))
* edit_note no longer replaces the wrong characters after "İ" ([77c6db7](https://github.com/isaac-douglas/wanderlog-mcp/commit/77c6db7a912e862039168750560556a8a4653627))
* edit_note refuses when the text occurs twice in one note ([87f802a](https://github.com/isaac-douglas/wanderlog-mcp/commit/87f802a24bf68734e51c1d38fcf667e1731523f5))
* edit_note says when nothing changed, and previews show what matters ([512de2a](https://github.com/isaac-douglas/wanderlog-mcp/commit/512de2a91a7622a29a26bd7e0020a10d7a201cfa))
* end the stdio server when its client goes away ([3a41157](https://github.com/isaac-douglas/wanderlog-mcp/commit/3a41157709bc1b762c0e92b32eac3e286c133b9a))
* find a month and day across the new year ([57fc6da](https://github.com/isaac-douglas/wanderlog-mcp/commit/57fc6da6aad959e2cf80cf8fceb05787cffd9def))
* finish a write when the connection goes mid-call, and claim less from a partial log ([63ff067](https://github.com/isaac-douglas/wanderlog-mcp/commit/63ff0675fa8d7b4f2218302ae76043266a368a63))
* flag an ambiguous place as an error, and name blocks without their ids ([e7a1e43](https://github.com/isaac-douglas/wanderlog-mcp/commit/e7a1e43a1273ea0c222500361f5a4ec266fdd465))
* get_trip_url gives the view-only link unless asked, says an edit link lets anyone change the trip, and never passes an edit link off as read-only ([f240a19](https://github.com/isaac-douglas/wanderlog-mcp/commit/f240a199caf5429a558eb4c798a018851f523f8c))
* **get_trip:** serve warm reads from cache, bound the cold subscribe with a REST fallback ([#93](https://github.com/isaac-douglas/wanderlog-mcp/issues/93)) ([ab9f9db](https://github.com/isaac-douglas/wanderlog-mcp/commit/ab9f9dba523db92f33984d70a49c998dcb826de5))
* harden the HTTP mode ([f923c00](https://github.com/isaac-douglas/wanderlog-mcp/commit/f923c004a3109dd87456f79061d04b8c0a4c61b8))
* hotel and guide replies survive missing or odd data, price each deal in its own currency, and say when the account's currency may have changed ([4d3a92a](https://github.com/isaac-douglas/wanderlog-mcp/commit/4d3a92ad99a62bbc60162fdaefb4503fa3f1f748))
* hotel and guide searches answer in short plain text, and a hotel search says when it has changed the account's currency ([576d46f](https://github.com/isaac-douglas/wanderlog-mcp/commit/576d46fda5bbfa36720cb7c9f610e8a2fc7a0243))
* **http:** answer 502, not 403, when Wanderlog fails the login check ([#90](https://github.com/isaac-douglas/wanderlog-mcp/issues/90)) ([4d4adbf](https://github.com/isaac-douglas/wanderlog-mcp/commit/4d4adbf3197fe73c59bcf4260640501f97535201))
* keep asking for the op log after a fetch that could not be sent ([c019a24](https://github.com/isaac-douglas/wanderlog-mcp/commit/c019a2496b643e9010d17414e815e3b7dd13580a))
* keep findHotels' callback optional ([2356143](https://github.com/isaac-douglas/wanderlog-mcp/commit/2356143a8fd50d39d34cd13aaff1fe209a06c886))
* keep search text and trip keys out of two more messages ([5269069](https://github.com/isaac-douglas/wanderlog-mcp/commit/526906924c18825ae6eb53627c6a5a571b50c0ff))
* keep the cached trip correct when a write races another edit ([b64734a](https://github.com/isaac-douglas/wanderlog-mcp/commit/b64734a0089f755af45f0ccc63213bf7a2d97677))
* keep trip keys out of request errors ([7077e9c](https://github.com/isaac-douglas/wanderlog-mcp/commit/7077e9cc541e6f8e8456a5cbf13ecf7316de36ee))
* let the live tests run past a leftover that cannot be deleted ([98ff66e](https://github.com/isaac-douglas/wanderlog-mcp/commit/98ff66e035c6dc2ad18462c941d4f878902b381d))
* limit, cancel and retry REST requests ([ef98191](https://github.com/isaac-douglas/wanderlog-mcp/commit/ef9819174023a4995860d4d16112ed6c26647016))
* make annotate_place replace an existing note instead of appending ([#76](https://github.com/isaac-douglas/wanderlog-mcp/issues/76)) ([dc0c49c](https://github.com/isaac-douglas/wanderlog-mcp/commit/dc0c49c5694bdd739bf5356d6b410061c8ca7ddc))
* make custom section mutations unambiguous ([#69](https://github.com/isaac-douglas/wanderlog-mcp/issues/69)) ([6e47231](https://github.com/isaac-douglas/wanderlog-mcp/commit/6e47231ef374179bd6fac694e783f807a00cf7a6))
* match a kind word as a word, and offer only references that work ([98a3562](https://github.com/isaac-douglas/wanderlog-mcp/commit/98a3562db9e2e131ae3f2a45571489adae4c3033))
* merge main, keep others' names on one line, and find a name typed as it was shown ([3d1190b](https://github.com/isaac-douglas/wanderlog-mcp/commit/3d1190b92ee7b19068284acbbe28aa5514957c1d))
* merge main, keeping names on one line in what an add says was saved ([08a9e7b](https://github.com/isaac-douglas/wanderlog-mcp/commit/08a9e7b0ec8c5b6482550b889cef9b80e057dbee))
* moving a list's only item into an empty list is no longer reported as unverified ([aa1f1b7](https://github.com/isaac-douglas/wanderlog-mcp/commit/aa1f1b7ae0704f10b567d55cf5bf0fd28ae68447))
* name untitled lists as such, not "normal" or "system section" ([caf3e04](https://github.com/isaac-douglas/wanderlog-mcp/commit/caf3e04c312bc193b4cfadcaa6f6f519f85fffb2))
* names with line breaks stay on one line, a link with unknown rights is not called an edit link, and no review count is made up ([bf87a7d](https://github.com/isaac-douglas/wanderlog-mcp/commit/bf87a7d397ae9c0f7168e474bff9680212ec4ad6))
* never let the destination win a pick the trip's lists would deny ([be57fdc](https://github.com/isaac-douglas/wanderlog-mcp/commit/be57fdc839bc8c55b202cdb8442fa7ddcd845ece))
* never pick one booking or place when a reference can mean several ([9121358](https://github.com/isaac-douglas/wanderlog-mcp/commit/91213587b5d204b8b1719ad344c1edfa1fb596c2))
* never print the cookie in error messages ([cc382a5](https://github.com/isaac-douglas/wanderlog-mcp/commit/cc382a57bdfa8442d74b291b797c807021ec824a))
* never store a retried edit twice, or trust an old copy of the trip ([24ca481](https://github.com/isaac-douglas/wanderlog-mcp/commit/24ca48185402b4507f7678c2feddde5cc6afeea4))
* no blank line under add_place notes, no empty hotel price buckets ([620ca1b](https://github.com/isaac-douglas/wanderlog-mcp/commit/620ca1bf973958d2a381d912ddb61c5105460b87))
* no edit link unasked when a trip has no view-only one, and no forwarding address outside the tool for it ([1b334f5](https://github.com/isaac-douglas/wanderlog-mcp/commit/1b334f5202a3265775c25ad27b2ae3ad2bc792d7))
* notes stored or sent in the other rich-text shape are no longer missed ([5c4c0f2](https://github.com/isaac-douglas/wanderlog-mcp/commit/5c4c0f288dfcd2baa2d43e88dff17b16106a6883))
* populate block.imageKeys so places show photos on iOS/iPadOS ([#10](https://github.com/isaac-douglas/wanderlog-mcp/issues/10)) ([#29](https://github.com/isaac-douglas/wanderlog-mcp/issues/29)) ([839e672](https://github.com/isaac-douglas/wanderlog-mcp/commit/839e6724a4e89a609a64e196702a62c11515549b))
* print trips without "out null", bare day headers or split emoji ([373c0e8](https://github.com/isaac-douglas/wanderlog-mcp/commit/373c0e8eb680cd46bd739df54f229c53ab8ba316))
* read back bold, italic, strike and links as notes wrote them ([be4b02b](https://github.com/isaac-douglas/wanderlog-mcp/commit/be4b02b864bd9e46fb5ad0f8940c0c26f9ec8a70))
* refetch the trip after Wanderlog rejects a change ([16ce2c6](https://github.com/isaac-douglas/wanderlog-mcp/commit/16ce2c660d679533d365c66c50e7a455843f9d7e))
* refetch the trip when another client recreates or deletes it ([6602487](https://github.com/isaac-douglas/wanderlog-mcp/commit/66024870ab945e1e07d38dbec7b39bdb564672d9))
* refuse a missing budget or journal, and accept overnight times ([723c4bf](https://github.com/isaac-douglas/wanderlog-mcp/commit/723c4bf83f912bb611a5e58ab0a1e63180144d44))
* refuse dates and times that do not exist ([15074a4](https://github.com/isaac-douglas/wanderlog-mcp/commit/15074a4936bcbc93a0705bcb97bcd157879747cc))
* refuse equal start and end times for a place, and new trip dates that end before they start (29c5ef8) ([67a87e2](https://github.com/isaac-douglas/wanderlog-mcp/commit/67a87e260bab30ecdcd75073bb1180c5da0a9513))
* refuse to "delete" a trip that belongs to someone else ([4048701](https://github.com/isaac-douglas/wanderlog-mcp/commit/40487019e07a8fb16459533991dd98c9f93baac5))
* remove a cached trip's update listeners when it is dropped, so they no longer pile up (b1045c2) ([67a87e2](https://github.com/isaac-douglas/wanderlog-mcp/commit/67a87e260bab30ecdcd75073bb1180c5da0a9513))
* report a null JSON0 path element as an invalid path ([d2449cb](https://github.com/isaac-douglas/wanderlog-mcp/commit/d2449cbb6e359ae4c72ac845b09edf0bddccec81))
* report a refused delete in the live-test cleanup ([bc7b01f](https://github.com/isaac-douglas/wanderlog-mcp/commit/bc7b01f382efcf0a8949c03648aebc59ec61100b))
* report Wanderlog's refusals instead of reading them as success ([9f91efe](https://github.com/isaac-douglas/wanderlog-mcp/commit/9f91efefc343ea10463d62bc0235c8300609a9e0))
* resolve a position's item in its destination, and keep a day's own note when dates shrink ([eff3e5f](https://github.com/isaac-douglas/wanderlog-mcp/commit/eff3e5f075f4fde40474f8e3f5dc489af56a7c34))
* resolve mutation paths under trip lock ([#57](https://github.com/isaac-douglas/wanderlog-mcp/issues/57)) ([74b2585](https://github.com/isaac-douglas/wanderlog-mcp/commit/74b25857e70d2f7c132c73a8a97bafea447a7b56))
* retry a failed sign-in check instead of failing until restart ([531e1a7](https://github.com/isaac-douglas/wanderlog-mcp/commit/531e1a722f87b64c6831a44b3b750e34e02840f0))
* retry once when Wanderlog says our edit is from the future ([f255e35](https://github.com/isaac-douglas/wanderlog-mcp/commit/f255e3537582ac7791dc08d755dec10c157135a8))
* say a shared heading is ambiguous, and do not add to the wrong list ([f5921c5](https://github.com/isaac-douglas/wanderlog-mcp/commit/f5921c5bb44ed4de052564248a39610c4790967e))
* say an edit may be saved when the connection drops before a retry ([d8f9f61](https://github.com/isaac-douglas/wanderlog-mcp/commit/d8f9f61e97a941ff4a4ba5c6dbb5f13a00dd9d79))
* say how to get a new cookie in the same plain words everywhere ([b38be87](https://github.com/isaac-douglas/wanderlog-mcp/commit/b38be87dafb400c7568f23b33747e2ccfed3ee94))
* say what may be missing when a trip can't be re-read after a write ([01678e8](https://github.com/isaac-douglas/wanderlog-mcp/commit/01678e8208d41c0dd05446edcbdc42ff2ab15049))
* **server:** reject handler args missing from the input schema ([2c991ec](https://github.com/isaac-douglas/wanderlog-mcp/commit/2c991ecbbb73d776c618edafebbd506c835c4e4b))
* **sharedb:** reject connect() on pre-handshake close or rejection ([#84](https://github.com/isaac-douglas/wanderlog-mcp/issues/84)) ([02c8165](https://github.com/isaac-douglas/wanderlog-mcp/commit/02c8165daf16591cfe55f5b7ad7029adaaae5846))
* **sharedb:** send handshake after init; stop stale sockets crashing the server ([#82](https://github.com/isaac-douglas/wanderlog-mcp/issues/82)) ([27e1d78](https://github.com/isaac-douglas/wanderlog-mcp/commit/27e1d78c19e7ebfc8a10f75c511084aeae11ca5a))
* shorten the server instructions so that none are cut off ([fd67d64](https://github.com/isaac-douglas/wanderlog-mcp/commit/fd67d64fbb6e8f786ff530bb433a062a86f248c3))
* show another editor's note edit that Wanderlog had to rebase ([2c1f24a](https://github.com/isaac-douglas/wanderlog-mcp/commit/2c1f24a9bc0cca563b25c60a3441b494ce8351ea))
* show edits that arrive together with the trip itself ([8f0ba89](https://github.com/isaac-douglas/wanderlog-mcp/commit/8f0ba896cc6afbc889f89e5c407be1d31c019681))
* skip autocomplete suggestions that have no place_id ([#77](https://github.com/isaac-douglas/wanderlog-mcp/issues/77)) ([a0cc6ba](https://github.com/isaac-douglas/wanderlog-mcp/commit/a0cc6ba3dac0ca3e5ab637d6e16c4cdba5578baa))
* sort undated flights last and match numbers stored with leading zeros ([60fafc3](https://github.com/isaac-douglas/wanderlog-mcp/commit/60fafc37117c933ffc566b03f6df67e290312927))
* stay up and explain when the cookie is missing or malformed ([6d7967c](https://github.com/isaac-douglas/wanderlog-mcp/commit/6d7967ca6eab0abd810eb684ea0a48ccd6c67278))
* stop guarding Wanderlog data with defined() ([05c2b12](https://github.com/isaac-douglas/wanderlog-mcp/commit/05c2b12120d76b409f70411b7899eaa55a83288f))
* stop reconnecting once Wanderlog refuses the cookie, and never queue two reconnect attempts at once (41fb228) ([67a87e2](https://github.com/isaac-douglas/wanderlog-mcp/commit/67a87e260bab30ecdcd75073bb1180c5da0a9513))
* take a place's name whole before reading its words as instructions ([6a17c40](https://github.com/isaac-douglas/wanderlog-mcp/commit/6a17c404dcfef9be5b0f8502f6071d0017c52d30))
* take a reference for a place whenever a place has its name ([d204948](https://github.com/isaac-douglas/wanderlog-mcp/commit/d204948cd058913daeffd0e9961b4827e89834a8))
* take an empty name for no name, and lower the mutation baselines ([ed52958](https://github.com/isaac-douglas/wanderlog-mcp/commit/ed5295820910a4b235c0643b52f564dd518cb8a4))
* take out of the server instructions what is not true of the tools ([0301eb6](https://github.com/isaac-douglas/wanderlog-mcp/commit/0301eb63763843351e638419047d9f51816801c4))
* **test:** mutate the files directly under src ([6c02ae6](https://github.com/isaac-douglas/wanderlog-mcp/commit/6c02ae669ab58f4062dd4dcf50411b593b3fdb85))
* **test:** stop mutation runs passing on missing or stale results ([bbbc6fd](https://github.com/isaac-douglas/wanderlog-mcp/commit/bbbc6fd61ea469caa7ecb9b090d7636a72229c1e))
* **test:** stop slow machines passing mutants as caught ([d053c72](https://github.com/isaac-douglas/wanderlog-mcp/commit/d053c72445d789451cd5243445344b7aa7c69415))
* try the op log again 5 minutes after a fetch goes unanswered ([69d2136](https://github.com/isaac-douglas/wanderlog-mcp/commit/69d2136efb3d3c453719d84fb703ee818ef3a816))
* update_trip_dates and get_trip describe what they really do, and get_guide says a guide is a stranger's writing ([bf02115](https://github.com/isaac-douglas/wanderlog-mcp/commit/bf021154a8b87413f4e19995e726e99f32a70757))
* URLs ending in ")" keep it ([cedcfaa](https://github.com/isaac-douglas/wanderlog-mcp/commit/cedcfaa1bcc7059aed77974d44773e9faff2fd24))
* weigh a linked expense, match flights by city, and name what moved ([fe9e8fc](https://github.com/isaac-douglas/wanderlog-mcp/commit/fe9e8fc0c7086eda8883b4f96884829f8204d8e2))


### Documentation

* say how to upgrade from 0.3 ([911204d](https://github.com/isaac-douglas/wanderlog-mcp/commit/911204dee4e122dea31454510efbabda78c80518))
