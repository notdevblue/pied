/** activate() throws. The daemon must still boot and other plugins must load. */
export default {
  apiVersion: 1,
  activate() {
    throw new Error('activation exploded');
  },
};
