import React from 'react';
import PropTypes from 'prop-types';
import createReactClass from 'create-react-class';

export class Panel extends React.Component {
  static propTypes = { title: PropTypes.string.isRequired, collapsed: PropTypes.bool };
  static defaultProps = { collapsed: false };
  render() {
    const { footer } = this.props;
    return <div>{this.props.title}{footer}</div>;
  }
}

export const Legacy = createReactClass({
  propTypes: { label: PropTypes.node },
  render() {
    return <span>{this.props.label}{this.props.hint}</span>;
  },
});

export function Badge(props) {
  return <b>{props.text}</b>;
}
Badge.propTypes = { text: PropTypes.string.isRequired };
