use castalia_filesystem_core::{
    ContentId, Error, ObjectReader, ObjectWriter, SnapshotView,
    builder::SnapshotBuilder,
    transfer::{TransferBudget, copy_snapshot},
};
use futures::executor::block_on;
use std::{cell::RefCell, collections::BTreeMap};

const BUDGET: TransferBudget = TransferBudget {
    max_objects: 16,
    max_bytes: 16_384,
};

#[derive(Default)]
struct Store(RefCell<BTreeMap<ContentId, Vec<u8>>>);

impl ObjectReader for Store {
    async fn get(&self, id: ContentId, max_bytes: usize) -> Result<Vec<u8>, Error> {
        let objects = self.0.borrow();
        let bytes = objects.get(&id).ok_or(Error::NotFound)?;
        if bytes.len() > max_bytes {
            return Err(Error::Limit);
        }
        Ok(bytes.clone())
    }
}

impl ObjectWriter for Store {
    async fn put(&self, bytes: &[u8]) -> Result<ContentId, Error> {
        let id = ContentId::for_bytes(bytes);
        self.0.borrow_mut().insert(id, bytes.to_vec());
        Ok(id)
    }
}

async fn build(store: &Store, path: &str, bytes: &[u8]) -> ContentId {
    let mut builder = SnapshotBuilder::new(ContentId::for_bytes(path.as_bytes()), 0).unwrap();
    builder.begin_file(path, 0, false).unwrap();
    builder.append_chunk(store, bytes).await.unwrap();
    builder.finish_file().unwrap();
    builder.finish(store).await.unwrap()
}

#[test]
fn portable_snapshots_restore_independently_after_source_is_dropped() {
    block_on(async {
        let paths = ["/alpha.txt", "/beta.bin"];
        let originals: [&[u8]; 2] = [b"alpha\r\n", b"\x00\xffbeta"];
        let source = Store::default();
        let roots = [
            build(&source, paths[0], originals[0]).await,
            build(&source, paths[1], originals[1]).await,
        ];
        assert_ne!(roots[0], roots[1]);

        let copies = [Store::default(), Store::default()];
        for (root, copy) in roots.into_iter().zip(&copies) {
            let view = SnapshotView::open(&source, root).await.unwrap();
            let ids = view
                .reachable_ids_bounded(BUDGET.max_objects, BUDGET.max_bytes)
                .await
                .unwrap();
            copy_snapshot(&source, copy, root, BUDGET).await.unwrap();
            let source_objects = source.0.borrow();
            let expected: BTreeMap<_, _> = ids
                .into_iter()
                .map(|id| (id, source_objects[&id].clone()))
                .collect();
            assert_eq!(*copy.0.borrow(), expected);
        }
        drop(source);

        for (index, copy) in copies.iter().enumerate() {
            let sibling = 1 - index;
            let restored = Store::default();
            copy_snapshot(copy, &restored, roots[index], BUDGET)
                .await
                .unwrap();
            assert_eq!(*restored.0.borrow(), *copy.0.borrow());
            let view = SnapshotView::open(&restored, roots[index]).await.unwrap();
            assert_eq!(view.id(), roots[index]);
            assert_eq!(view.validate_tree().await.unwrap(), 2);
            assert_eq!(
                view.read_range(paths[index], 0, originals[index].len())
                    .await
                    .unwrap(),
                originals[index],
            );
            assert!(matches!(
                view.lookup(paths[sibling]).await,
                Err(Error::NotFound)
            ));
            assert!(matches!(
                SnapshotView::open(&restored, roots[sibling]).await,
                Err(Error::NotFound)
            ));
        }
    });
}

#[test]
fn incomplete_and_unsupported_snapshots_are_rejected_before_copying_the_root() {
    block_on(async {
        let source = Store::default();
        let bytes = b"required content";
        let root = build(&source, "/file", bytes).await;
        source
            .0
            .borrow_mut()
            .remove(&ContentId::for_bytes(bytes))
            .unwrap();

        let destination = Store::default();
        assert_eq!(
            copy_snapshot(&source, &destination, root, BUDGET).await,
            Err(Error::NotFound),
        );
        assert!(!destination.0.borrow().contains_key(&root));

        let root_bytes = source.get(root, BUDGET.max_bytes as usize).await.unwrap();
        let original = std::str::from_utf8(&root_bytes).unwrap();
        let unsupported = original.replace("\"schema_version\":1", "\"schema_version\":2");
        assert_ne!(unsupported, original);
        let unsupported_root = source.put(unsupported.as_bytes()).await.unwrap();
        assert_eq!(
            copy_snapshot(&source, &destination, unsupported_root, BUDGET).await,
            Err(Error::UnsupportedVersion(2)),
        );
        assert!(!destination.0.borrow().contains_key(&unsupported_root));
    });
}
